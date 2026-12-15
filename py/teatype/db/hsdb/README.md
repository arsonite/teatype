# HSDB - Hybrid Storage Database

An in-memory object database with a write-through raw-file store on disk, served over HTTP.
Models are plain Python classes; queries run against in-memory indices; the disk copy is a
JSON-file-per-entry mirror.

Status of this document: written from reading the code and running it (examples below were executed).
Statements marked **(verified)** were reproduced by running code, **(code)** come from reading it only.

---

## 1. Architecture

```mermaid
flowchart LR
    subgraph Host process - first importer
        M[HSDBModel classes] --> HS[HybridStorage singleton]
        HS --> IDB[IndexDatabase - memory]
        HS --> RFH[RawFileHandler - disk]
        U[HSDB unit - FastAPI/uvicorn thread] --> HS
    end
    RFH --> FS[(hsdb/indexdb/&lt;plural&gt;/&lt;id&gt;.json)]
    C1[HSDBClient in process B] -- HTTP /hsdb/... --> U
    C2[HSDBClient in process C] -- HTTP /hsdb/... --> U
    C0[HSDBClient in the host itself] -- HTTP /hsdb/... --> U
```

| Layer       | File                                                                                      | Role                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Models      | `core/HSDBModel.py`, `HSDBAttribute.py`, `HSDBRelation.py`, `HSDBField.py`, `HSDBMeta.py` | Declarative schema, validation, serialization, ORM-ish classmethods                                |
| Query       | `core/HSDBQuery.py`                                                                       | Chainable query builder, also parses URL query strings                                             |
| Memory      | `IndexDatabase.py`, `indices/*`                                                           | Primary index + model index + field index + relational index                                       |
| Disk        | `RawFileHandler.py`, `RawFileStructure.py`                                                | JSON file per entry under a fixed folder tree                                                      |
| Glue        | `HybridStorage.py`                                                                        | Singleton that applies every write to memory first, then disk                                      |
| Serving (A) | `HSDBServer.py`, `django_support/*`                                                       | Django + DRF server with auto REST routes per model (standalone script style)                      |
| Serving (B) | `modulo/hsdb.py` (`HSDB` unit) + `HSDBClient.py`                                          | Embedded FastAPI server in a background thread + name-based init-or-connect client (see section 6) |

Two serving paths exist and are independent: **(A)** `HSDBServer` is a blocking Django `runserver`
(`examples/student-db/student_db_server.py`), **(B)** the `HSDB` modulo unit is what you import from application code.
Both sit on the same `HybridStorage`.

---

## 2. The hybrid memory-disk store

### Write path (`HybridStorage.create_entry`)

1. `IndexDatabase.create_entry` builds the model instance (validation happens in `HSDBModel.__init__`),
   adds it to the primary index, the model index and all indexed-field indices.
2. If `write=True` and not cold mode, `RawFileHandler.create_entry` writes `<root>/hsdb/indexdb/<plural>/<id>.json`.
3. If the file does not exist afterwards, the memory entry is **rolled back** and `410` is returned.

`update_entry` / `delete_entry` apply to memory first, then disk. **Disk failures there are only logged**:
memory and disk can diverge silently.

Return codes used throughout: `200` ok, `404` not found, `409` already exists, `410` disk write lost, `500` error.

### Read path

Reads never touch disk. Everything is served from memory:

| Lookup                                                 | Cost                          | Mechanism                                        |
| ------------------------------------------------------ | ----------------------------- | ------------------------------------------------ |
| by id                                                  | O(1)                          | primary index (`Index`, dict keyed by id string) |
| all of a model                                         | O(1) to get ids               | `ModelIndex`: `{ModelName: {ids}}`               |
| equality on an `indexed=True` attribute                | O(1)                          | `FieldsIndex`: `{"Model.field": {value: {ids}}}` |
| anything else (`>`, `<`, `contains`, non-indexed `==`) | O(n) over the model's entries | linear filter                                    |
| relation lookup                                        | O(1)                          | `RelationalIndex` (forward + reverse dicts)      |

Multiple indexed equality conditions are intersected. Remaining conditions are filtered linearly on the narrowed set.

### Cold mode

`cold_mode=True` is memory only, **nothing touches disk**: no folder tree, no entry or model files, and no lock/registry files either.
Discovery then works without files: the host holds an abstract unix socket `\0hsdb:<name>` as its singleton lock (Linux only, released
by the OS on exit) and listens on a port derived from the name (`default_port(name)`, 10000-29999, so passing `port` is rejected).
Clients fall back to that port when no `runtime/server.json` exists and read the schemas from `GET /hsdb/schema` instead of `models/*.json`.
Different names can in theory hash to the same port; the second host then fails to start. Otherwise the folder is
`<root>/hsdb/<name>/` with root = `root_path` -> env `HSDB_ROOT_PATH` -> `/var/lib`; if it cannot be created the process **exits** (`err(exit=True)`).

### Folder layout (`RawFileStructure._FS`, per database `<root>/hsdb/<name>/`)

`audits`, `backups/{indexdb,migration,rawfiles}`, `exports`, `indexdb`, `logs/{migrations,reads,writes}`,
`lut`, `models`, `rawfiles`, `redundancy`, `rejectpile/{indexdb,rawfiles}`, `reports`, plus `runtime/server.json` and `runtime/server.lock` (section 6).
Used today: `indexdb/<plural>/<id>.json` (entries), `models/<Model>.json` (schema descriptors, written at host start) and, for migrations (section 7),
`logs/migrations/migrations.json`, `backups/migration`, `logs/migrations` and `rejectpile/indexdb`. The rest is scaffolding.

### Restart behaviour: restored from disk

The `HSDB` unit calls `HybridStorage.restore()` on start (non-cold): it reads `indexdb/<plural>/*.json` back into memory and keeps ids,
`created_at`, `updated_at` and relation ids **(verified: restart, query, patch, delete, relations after restore)**. `RawFileHandler` writes
relations as ids (`null` for an unset optional relation); files written before that have no relations. Models are rebuilt with
`Model(data, _restore={'id', 'created_at', 'updated_at'})`, which is also how a client-chosen id is applied on create.
A file that no longer fits its model (new required field, removed or retyped attribute) is **skipped with an error** and counted in
`HybridStorage.skipped`; the host then warns "N entries could not be restored, a migration is probably missing" **(verified)**. Fix such data with a migration (section 7).
The older `HybridStorage.install_index_files()` is still broken: it expects `{base_data, model_data, ...}` but the files are flat dicts.

---

## 3. Models

```python
class Student(HSDBModel):
    age        = HSDBAttribute(int, required=True, indexed=True)
    name       = HSDBAttribute(str, required=True, searchable=True)
    university = HSDBRelation.ManyToOne(University, required=True)
```

- Attribute types: `bool, dt, float, int, str`. Options: `required, indexed, unique, computed, editable, default, max_size, searchable, description`.
- Base attributes on every model: `id`, `created_at`, `updated_at` (all computed; passing them in `data` raises).
- Ids are generated at construction (`generate_id()`), **global across models** (not per model).
- Relations: `OneToOne`, `ManyToOne`, `ManyToMany` (`HSDBRelation.<Kind>(TargetModel)`). Stored as ids in the `RelationalIndex`,
  accepted as model instances, id strings, or id wrappers.
- Class metadata is derived on first instantiation: `model_name`, `resource_name(_plural)` (kebab case, `-model` suffix stripped), `path = <plural>/<id>.json`.
- Serialization: `Model.serialize(instance, include_relations=False, expand_relations=False)`.
  **Relations are omitted by default**; `include_relations` adds ids, `expand_relations` nests full objects (one level).
- Classmethods: `create, get, all, find_by, count, schema`; instance: `save, update, delete, validate`.
  They act on `HybridStorage.instance()` of _the current process_, so they only work in the host process.
- `unique=True` is **not enforced** on create (no check in `IndexDatabase.create_entry`) (code).

---

## 4. Querying

```python
Student.query.where('age').greater_than_or_equals(18).sort_by('name', 'desc').first()
```

Verbs: `equals, greater_than(_or_equals), less_than(_or_equals), contains`, aliases `eq/gt/gte/lt/lte`.
Terminals: `all, collect, first, last, count, get(id), paginate(page, size)`, plus iteration/`len`.
A query object is single-use (`already_executed`). `page=-1` means last page.

### URL form (`HSDBQuery.from_params`, used by both servers)

`?age__gte=18&gender=male&sort=-name&page=0&page_size=20&include_relations=true`

- Operators: `eq` (default), `gt`, `gte`, `lt`, `lte`, `contains`. `ne` and `in` are parsed but **silently ignored**.
- Values are coerced: `"18"` -> int, `"1.5"` -> float, `"true"/"false"` -> bool, `"null"/"none"` -> None.
  A _string_ field whose value looks numeric (e.g. `"123"`) can therefore not be matched.
- `limit` only works together with `page`. `fields` and `ids_only` make the result non-model objects, which the
  serialization step cannot handle (the REST views and the HSDB unit do not support them).
- `HSDBQuery.to_query_string()` is the inverse and exists for building these URLs.

---

## 5. Quirks and gotchas

**Singleton / initialization**

- `HybridStorage` is a `Singleton` singleton: the first construction wins, later `models`/`root_path`/`cold_mode` arguments are ignored.
- Anything that calls `HybridStorage()` bare (`HSDBQuery(...)`/`Model.query`, and instantiating any model that has relations) creates the
  default **non-cold** storage if none exists yet -> tries `/var/lib/hsdb` and may exit. In a client process never instantiate relation-bearing
  models or use `Model.query`; use `HSDBClient`.
- Import cycle: `core/` and `indices/` import `HybridStorage`/`IndexDatabase` from the package while `teatype/db/hsdb/__init__.py` is still
  executing, so `from teatype.db.hsdb import HybridStorage` yields the **module**, not the class (`'module' object is not callable`).
  Code in this cycle must import lazily from the submodule path (`from teatype.db.hsdb.HybridStorage import HybridStorage`).
- `HybridStorage` subclasses `Thread` but is never started; `coroutines/*.py` are empty; the queues are unused.

**Behaviour**

- Entry ids are global: `HybridStorage.fetch_entry(id)` does not check the model. The HSDB unit adds that check per route.
- Querying a completely empty database raises `KeyError('No db entries found')` (also `first()`/`last()`).
- Cold mode + `create_entry(write=True)` always yields `410` because no file is ever produced. Pass `write=False` in cold mode (the HSDB unit does).
- `HybridStorage.delete_entry` for an unknown id returns `500` (not `404`), because the lookup raises inside its `try`.
- `RawFileHandler.create_entry(model_instance, compress)` takes `compress` as 2nd parameter; `HybridStorage` passes `overwrite_path` there.
- `BaseIndex.__iter__` yields **values**, while `IndexDatabase.fetch_all()` and `print()` iterate it as if it yielded ids (code, not run).

**Modulo unit (`ApplicationUnit`) traps that the HSDB unit works around**

- `CoreUnit` forbids `Unit(...)`; use `Unit.create(**kwargs)` (keyword args only).
- `ApplicationUnit.__init__` installs SIGINT/SIGTERM handlers that call `shutdown()` and then **do not exit**, i.e. they swallow Ctrl+C for the whole host process; it also only works on the main thread. `HSDB` overrides `_setup_signal_handlers` to a no-op.
- The backend thread is non-daemon, so the host process would never exit. `HSDB` sets `backend.daemon = True`.
- Defaults start a Vite dashboard (`pnpm start`), Redis service, RAX and socket units. `HSDB` disables all of them.
- `teatype.modulo.hsdb` is both a submodule and (via `modulo/__init__.__getattr__`) a lazy attribute. If the submodule is imported first,
  `from teatype.modulo import hsdb` returns the module, not a client. Prefer `from teatype.modulo.hsdb import HSDB`.

---

## 6. Named databases: init-or-connect (`hsdb` registry + `HSDBClient`)

### Usage

Host script (the only one that needs the classes):

```python
from teatype.modulo.hsdb import hsdb

db = hsdb.init('school', models=[School, Student])      # non-cold, data in <HSDB_ROOT_PATH>/hsdb/school/
if db.server:                                            # True only in the hosting process
    db.create(School, {...})
```

Any other process, no classes needed:

```python
from teatype.modulo.hsdb import hsdb

db = hsdb['school']                                      # == hsdb.connect('school'), ConnectionError if nobody hosts it
db.Student.find(age=18)                                  # model proxy built from models/Student.json
```

A database is identified by its **name**, like a Postgres database; the port is chosen randomly and published, not configured.

1. `init()` takes an `flock` on `<db folder>/runtime/server.lock`. The lock holder is the host: it starts `HybridStorage` + FastAPI/uvicorn (daemon thread),
   writes `models/<Model>.json` for every model, waits until the server answers, then publishes `runtime/server.json` (`name, host, port, pid`).
2. If the lock is already held, `init()` connects instead (waiting up to `startup_timeout` for `runtime/server.json`), so simultaneous starts are race-free.
   The OS releases the lock when the host dies; the host also removes `runtime/server.json` on exit and a stale one is deleted by the next host.
3. `connect()`/`hsdb[name]` reads `runtime/server.json`, verifies via `GET /hsdb` that the answering service is HSDB **and** has that name,
   then loads `models/*.json` into `client.models`. Clients are cached per name in the process.
4. One process hosts at most one database (`HybridStorage` is a per-process singleton, `init()` of a second name raises) but can connect to many.
   Different names use different folders, ports and servers.

Root resolution is `root_path` -> env `HSDB_ROOT_PATH` -> `/var/lib`, identically for host and clients, so processes must agree on it
(the manual scripts set the env var). The lock is `fcntl` (non-cold) or an abstract unix socket (cold), i.e. Linux/POSIX only. The server dies with the **hosting process**.

### Schema-driven models (no classes in clients)

`models/<Model>.json` is `Model.schema()`: attributes (type, required, computed, indexed, unique, ...) and relations (kind, target model).
`client.Student` / `client.model('Student')` returns an `HSDBRemoteModel` with `fields`, `create`, `update`, `get`, `find`, `all`, `count`,
`delete`, `query()`. `create`/`update` validate client-side against the schema (unknown fields, missing required fields, int/str/float/bool types)
before any request is sent. Cold-mode databases write no schema files; their clients get the same schemas from `GET /hsdb/schema`.

### Client API (`HSDBClient`)

Models are given as class or name string. Results are **dicts**, not model instances (model constructors refuse computed fields like `id`).

```python
db.count('Student')
db.get('Student', id)                                  # dict or None
db.all('Student', expand_relations=True)
db.find('Student', gender='male', age__gte=18, sort='-name')
db.query('Student').where('age').greater_than_or_equals(18).sort_by('age', 'desc').first()   # same verbs as HSDBQuery (no gt/gte aliases)
db.create('Student', {...})                            # relations by id string
db.update('Student', id, {'age': 21})                  # PATCH, partial
db.delete('Student', id)                               # bool
db.info()                                              # {'service','name','pid','models':{name:count}}
```

`HSDBRemoteQuery` supports `where, equals, greater_than(_or_equals), less_than(_or_equals), contains, sort_by, paginate, all, first, last, count`
(`count()` fetches the list). Two conditions with the same field and operator overwrite each other.

### HTTP routes (all JSON, served by the unit)

| Method               | Path                 | Purpose                                                                                          |
| -------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| GET                  | `/hsdb`              | identity + per-model counts                                                                      |
| GET                  | `/hsdb/{Model}`      | query via `from_params` syntax                                                                   |
| POST                 | `/hsdb/{Model}`      | create, optional `id` in the body is used as the entry id (`[A-Za-z0-9_-]{1,128}`, 409 if taken) |
| GET / PATCH / DELETE | `/hsdb/{Model}/{id}` | read / partial update / delete (404 if id missing or belongs to another model)                   |
| POST                 | `/hsdb/{Model}/bulk` | body `{create: [rows], update: [{id, data}], delete: [ids]}`, applied in that order, max 1000 operations (413) |

**Raw files** (images and the like) are a field type: `image = HSDBRawFile(image_jpeg, image_png, max_bytes=10*1024*1024)` on a model. Like `HSDBAttribute(str)` it takes the types it holds, which live in `core/HSDBRawFileType.py`: `image_jpeg`, `image_png`, `image_webp`, `image_gif`, `image_avif`, `image_svg`, `pdf`, and `bytes` for anything (`octet_stream`); no argument means all images (`IMAGES`). Each type is a class with `mime`, `extension` and `matches(data)` (magic bytes), looked up by `raw_file_type(type_or_mime)` and `raw_file_type_of_extension(ext)`; other types raise `ValueError`. There is no route for uploads, the bytes go in the entry itself on `POST`/`PATCH` (also `/bulk`): `{"image": {"type": "image/png", "data": "<base64>"}}` or a `data:image/png;base64,...` string. The server stores the file content-addressed in `rawfiles/<attribute name>/<sha256>.<ext>` (models that share an attribute name share the folder; the same bytes are stored once) and keeps that relative path in the field, so reading the entry gives the path and `GET /hsdb/rawfiles/<name>/<file>` serves it (immutable cache). Sending the path back keeps the file, `null` or `""` means no file, replacing or deleting an entry deletes the file once no entry points to it. 400 for invalid base64, 415 for a type the field does not take or bytes that are not such a file, 413 above `max_bytes`, 501 in cold mode. On start `_adopt_files` moves data URLs and the older `rawfiles/<hash>.<ext>` paths of such fields into their folder. Python side: `RawFileHandler.write_raw_file(data, ext, folder)`, `raw_file_path(relative)`, `delete_raw_file(relative)`.

Relation values are ids of existing entries of the target model (400 otherwise, so create parents before children, also inside one bulk request).
`GET /hsdb/{Model}?<relation>=<id>` filters by a many-to-one relation. `id`, `created_at` and `updated_at` in a PATCH body are ignored. Relations can be set and changed, `null` unsets an optional one.
`/bulk` answers `{create: [...], update: [...], delete: [...]}` with `{ok: true, data}` or `{ok: false, status, error}` per item, a failing item does not stop the others (`HSDBClient.bulk`, `HSDBBaseAPI.bulk`).

`include_relations` / `expand_relations` are accepted on the GET and PATCH routes. `GET /hsdb/{Model}?fields=a,b` returns only those fields
(plus `id`), `GET /hsdb/schema` returns all model schemas. Browsers can call the server only if `hsdb.init(..., cors_origins=<regex>)` allows their
origin (default: no CORS headers). The unit also keeps the generic `ApplicationUnit` routes
(`/status`, `/api/app/status`, `/api/logs`, ...). Handlers are plain `def`, so FastAPI runs them in its thread pool.

### Why HTTP and not Redis

Measured on loopback in this setup: `HSDBClient.get` by id **~0.95 ms** median, indexed `find` **~1.2 ms**, full-collection sorted
query (200 rows) **~4 ms** (keep-alive `requests.Session`). A bare Redis `PING` is ~0.04 ms, but a request/response over Redis would
additionally need a worker thread, a reply channel and serialization in the host, and a running Redis daemon; the repo's Redis layer is pub/sub
message dispatch, not RPC. The achievable gain is a fraction of a millisecond per call while adding an infrastructure dependency, so HTTP was
chosen (also: works across machines, debuggable with curl, reuses `from_params`). If per-call latency ever matters, batch with `find` instead
of many `get` calls, or add a Redis list-based RPC behind the same `HSDBClient` interface.

### Security

The server has no authentication and exposes create/update/delete. It binds to `127.0.0.1` by default; do not expose it on other interfaces
without adding auth. Model names from URLs are looked up in the registered-model dict (no dynamic import/eval).

### Multi-user databases (tenancy)

`hsdb.init('<name>', models=MODELS, tenancy=signed_header_owner('<assertion key file>'))` (`teatype/db/hsdb/tenancy.py`) makes a
database per-user. `user_id` is an attribute of `HSDBModel` itself (optional), models declare nothing.

-   The server sets `user_id` on create (a client value is replaced), refuses to change it, hides it in responses, and answers
    `404` for entries of other users and `401` for a request without a valid identity. Queries only see the own entries.
-   The identity is a signed assertion (`X-Homepie-Assertion`, `v1.<user id>.<expires>.<hmac>`, 60 s) issued by homepie's auth
    server and set by nginx, never a plain header. A missing or unreadable key file fails closed (`401`).
-   Existing data is tagged by a migration (`user_id` stamped with `legacy_owner_id()`: `HSDB_LEGACY_OWNER_ID` or the
    `legacy_owner` of homepie's `users.json`). Run the migration only after the auth server created the ids, and back up the
    database first, it rewrites every entry file.
-   Admin plane: with a tenancy the server also serves `/hsdb-admin` (overview), `/hsdb-admin/{model}` (all entries of all users,
    `limit`, `offset`, `q`, `owner`) and `PATCH`/`DELETE /hsdb-admin/{model}/{id}`, plus `POST /hsdb-admin/{model}/bulk-delete` (`{ids}`, 1-500),
    `GET /hsdb-admin/owners` (entries per owner and model, `''` = no owner) and `POST /hsdb-admin/purge` (`{owners: [ids]}`, deletes
    everything of these owners in every model, never the unowned entries). It only accepts `X-Homepie-Admin-Assertion`
    (`admin1.<user id>.<expires>.<hmac>`, 30 s, a different message than `v1`, so a user's assertion is no admin credential).
    `signed_header_admin(<key file>, read_only=True)` gives a database without tenancy an admin plane that cannot change
    anything, `signed_header_owner(..., admin=False)` leaves it off. Edits keep the entry's owner.
-   Values are type-checked on every update (also `/hsdb/`): a wrong type is a `400` instead of an entry that no longer loads.
-   Without `tenancy=` nothing changes (single-user, no checks).
-   Tests: `py/tests/ci-cd/test_hsdb_tenancy.py`.

---

## 7. Migrations

Changing a model no longer means deleting the database: a **migration** edits the raw `indexdb` files before the models are loaded.
Without one, entries that no longer fit are skipped at restore (section 2). Everything here was executed in `py/tests/ci-cd/test_hsdb_migrations.py` **(verified)**.

### Where and how it runs

```python
db = hsdb.init('school', models=[School, Student])                        # folder "migrations" next to this script
db = hsdb.init('school', models=[...], migrations_path='db/migrations')   # relative to the calling script (or absolute)
db = hsdb.init('school', models=[...], migrations_cold_mode=True)         # dry run of all pending migrations
```

- Default folder: `migrations` next to the script that calls `init` (`path.caller_parent()`). No folder = no migrations, silently.
- `HSDB_MIGRATIONS_COLD_MODE=1` is the default of `migrations_cold_mode` (`1/true/yes/on`).
- Only the process that wins the host lock migrates, inside `hsdb.init` after the lock, before `HSDB.create`/`HybridStorage.restore()` **(code)**.
  `cold_mode=True` databases (memory only) never migrate.
- Implementation: `HSDBMigrator.py` (engine), `core/HSDBMigration.py` (base class). Failures raise `HSDBMigrationError` (a `RuntimeError`) out of `init`,
  the server is not started and the lock is released.

### Migration files

`<number>_<snake_name>.py`, e.g. `0001_add_workout_notes.py`, with **exactly one** `HSDBMigration` subclass. Files not matching `^\d+_.*\.py$`
(`__init__.py`, `__pycache__`) are ignored, duplicate numbers (`0001_a.py` + `1_b.py`) are an error. Files are loaded with `importlib` under the
module name `hsdb_migration_<number>_<name>`; nothing is added to `sys.path`. Do not override `__init__`.

Applied migrations are recorded in `<db folder>/logs/migrations/migrations.json` (next to the run logs; a `migrations.json` of an older version in the db folder is moved there on start): `[{"id": 1, "name": "add_workout_notes", "applied_at": "..."}]`.
At every host start the unrecorded ones run in number order, each recorded after it succeeded **(verified)**. A pending migration with a number
**below** an already applied one is refused (`HSDBMigrationError`), a recorded migration whose file is gone only logs a warning.
Every migration run writes one json to `<db folder>/logs/migrations/<number>_<name>_<timestamp>.json`: `{migration, status, timestamp, collections, error?}`.
`status` is `applied`, `dry_run` (cold), `recorded_empty` or `failed` (with `error`); `collections` holds the full result per collection (before/after of every changed entry,
created, deleted, rejected).
On a database without any entries nothing can be migrated: pending migrations are recorded as applied without running (a migration that only seeds data is therefore skipped there).

### The hook API

```python
class AddWorkoutNotes(HSDBMigration):
    cold_mode = False                    # class attribute, True = dry run (below)

    def migrate(self):                   # abstract, called once with the raw data loaded
        notes = self.table('Note')       # model class name (or class) -> folder via kebabify(name, remove='-model', plural=True)
        ...
    def validate(self): ...              # optional, called after migrate(); raise to abort
```

| Call                                    | Effect                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `self.table(name)`                      | collection of a model; also takes the raw folder name of a model that no longer exists, `KeyError` for unknown ones |
| `self.tables()`                         | folder names of all collections with entries                                                                      |
| `self.log(message)`                     | log line prefixed with the migration                                                                              |
| `table.add_field(name, default=None)`   | sets the field on rows that lack it; `default` may be a `callable(row)`                                           |
| `table.rename_field(old, new)`          | `ValueError` if a row already has `new`                                                                           |
| `table.remove_field(name)`              |                                                                                                                   |
| `table.transform(fn)`                   | `fn(row)` edits in place or returns a new dict (the id is kept)                                                   |
| `for row in table`, `table[id]`, `len`, `id in table`, `table.get(id)` | rows are the plain dicts of the json files: fields, `id`, `created_at`, `updated_at`, relation ids (`None` = unset) |
| `table.create(data, id=None)`           | generated id (`generate_id`) and `created_at`/`updated_at` = now, unless given                                    |
| `table.delete(id)`                      |                                                                                                                   |
| `table.reject(id, reason)`              | moves the entry to `rejectpile/indexdb/<folder>/<id>.json` as `{reason, migration, rejected_at, data}`            |
| `table.rename('Exercise')`              | moves the whole collection to another model name                                                                  |
| `table.drop()`                          | deletes the whole collection                                                                                      |

Ids, `created_at` and `updated_at` are never touched unless the hook does. An entry must stay a dict whose `id` equals its key and must be JSON-serializable.

### What happens on a real run

1. The hook works on an **in-memory copy** of all `indexdb` files. Nothing is written until `migrate()` and `validate()` returned. If the hook raises, startup is aborted
   with the traceback and the message that the data is untouched **(verified)**.
2. Commit: `indexdb` is copied to `backups/migration/<number>_<name>_<timestamp>/`, then changed/new entries are written (same formatting as `RawFileHandler`, atomically via temp file + `os.replace`),
   removed ones deleted, rejected ones moved, emptied collection folders removed, and the migration recorded.
3. If anything fails during the commit, `indexdb` is restored from that backup and startup is aborted **(verified)**. Backups are kept, delete old ones yourself.

Then the server starts and `restore()` loads the migrated files. Before migrations run, `models/*.json` of the previous start are compared with the current `Model.schema()`
(the unit overwrites them afterwards): a changed model is logged as `Model "Note" changed (+pinned, -legacy, ~text)`, as hint when migrations are pending, as warning when none is
(`entries that no longer fit are skipped at restore`). Migrations are never generated.

### Cold mode = dry run

`cold_mode = True` on a migration class, or `migrations_cold_mode=True` / `HSDB_MIGRATIONS_COLD_MODE=1` for all of them, simulates instead of applying **(verified)**:

- The hook runs on the in-memory data, **nothing is written to `indexdb`**, no backup, nothing recorded.
- A report is printed per collection (`3 changed, 1 created, 0 deleted, 0 rejected`) with up to 3 sample `before -> after` diffs; the full result is in the migration log (below).
- Pending migrations are chained in memory, so migration 2 sees the result of 1 and a whole chain can be checked. Real migrations **before** the first cold one are applied for real,
  the first cold one and everything after it is only simulated.
- Afterwards the process exits with `SystemExit("... cold migration run finished, nothing was applied ..., remove cold_mode to apply")` (exit code 1, no server): serving old-format data against the new models would be wrong.

### Example (copy to `<script folder>/migrations/0001_add_workout_notes.py`)

```python
from teatype.db.hsdb.core import HSDBMigration

class AddWorkoutNotes(HSDBMigration):
    cold_mode = True                                  # first check the report and the log, then remove this line

    def migrate(self):
        workouts = self.table('Workout')
        workouts.add_field('notes', '')               # new attribute
        workouts.add_field('slug', lambda row: row['name'].lower().replace(' ', '-'))
        workouts.rename_field('desc', 'description')
        workouts.remove_field('legacy_flag')
        workouts.transform(lambda row: row.update(reps=int(row['reps'])))    # type changed str -> int
        for row in workouts:
            if row['reps'] < 0:
                workouts.reject(row['id'], 'negative reps')                  # -> rejectpile/indexdb/workouts/<id>.json
        self.table('OldExercise').rename('Exercise')  # model was renamed
        self.log(f'{len(workouts)} workouts left')
```

### Limitations

- The data of the whole database is held in memory (twice, for the diff) while migrating, and backups copy all of `indexdb`.
- Only `indexdb` entries are migrated (not `rawfiles`); deleting or rejecting a relation target is not cascaded, fix the referring rows in the same hook.
- Only the host runs migrations; other processes just connect. A hook runs arbitrary Python: it is only as safe as the code you put in it.
- Not atomic across several migrations (each is applied and recorded separately); `reject` stores the row as it is at that point of the hook.
- A corrupt json file in `indexdb` aborts the start while migrations are pending.

---

## 8. Examples and manual test scripts

`py/tests/integration/hsdb/manual/` (data lands in the gitignored `teatype/dist/hsdb/school/`), run in this order from that folder:

```bash
python 01_host.py          # defines models, hsdb.init('school', ...), seeds, keeps running until Enter
python 02_client_read.py   # hsdb['school'], reads via schema-built models, no model classes
python 03_client_write.py  # create/update/delete + client-side validation, checks the files on disk
```

Re-running `01_host.py` seeds again and adds new files next to the old ones (ids are new each run; nothing is reloaded, see section 2).

`examples/student-db/student_db_hsdb.py` is the same pattern with cold mode (run it twice: host, then client).
`examples/student-db/student_db_server.py` is the standalone Django (`HSDBServer`) variant with auto REST routes per model.

---

## 9. Fixes made while building the unit

These were pre-existing breakages that blocked creating/serving entries:

- `HybridStorage.__init__`: `IndexDatabase` resolved to the module (import cycle) -> lazy import.
- `HSDBRelation.__init__`, `HSDBQuery.__init__`: same cycle for `HybridStorage` -> lazy import.
- `RawFileHandler` / `parse_index_files`: used `fs.index`, folder was renamed to `indexdb` -> `fs.indexdb`.
- `HybridStorage.create_entry`: `model_instance.serialize()` (classmethod without instance) -> `model_instance.model.serialize(model_instance)`.
- `HSDBModel.__setattr__`: relations given as plain id strings (the JSON case) crashed on `.instance` -> wrapped into a field.
- `HSDBModel.serialize`: imported `HSDBRelation` from the package (not exported) -> removed, it is already imported at module top.
- `django_support/views.py`: imported `HSDBQuery` from the package root -> from `core`.
- `modulo/__init__.py`: lazy `hsdb` accessor imported a non-existent `teatype.db.hsdb.HSDB`.
- `HSDBClient.py` was a stub that instantiated a unit at import time; replaced by the HTTP client.

## 10. Open items (not changed)

- One-to-many/many-to-many access, cascading deletes. (An optional many-to-one is cleared by PATCHing `null`.)
- Enforce `unique=True`; `ne`/`in` operators; `ids_only`/`fields` serialization.
- Relation resolution only fully implemented for many-to-one in `HSDBRelation._RelationWrapper` (see TODOs in `HSDBModel.py`).
- Detached host process (models passed by import path) instead of "dies with the launching process".
