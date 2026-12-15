# Copyright (C) 2024-2026 Burak Günaydin
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in
# all copies or substantial portions of the Software.

# Standard-library imports
import atexit
import base64
import contextlib
import fcntl
import json
import os
import re
import socket
import time
import typing
from typing import List

# Third-party imports
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from teatype.db.hsdb import HybridStorage
from teatype.db.hsdb.HSDBClient import HSDBClient, default_port
from teatype.db.hsdb.HSDBMigrator import HSDBMigrator
from teatype.db.hsdb.RawFileStructure import database_path
from teatype.db.hsdb.tenancy import Admin, Tenancy
from teatype.db.hsdb.core import HSDBAttribute, HSDBQuery, HSDBRawFile
from teatype.db.hsdb.core.HSDBRawFileType import octet_stream, raw_file_type, raw_file_type_of_extension
from teatype.io import env, path
from teatype.logging import log, success, warn
from teatype.modulo.units.application import ApplicationUnit

# Ids chosen by clients end up in file names, so only allow a safe alphabet
_ENTRY_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')
_COMPUTED = ('id', 'created_at', 'updated_at')
_BULK_ACTIONS = ('create', 'update', 'delete') # Applied in this order, results come back in the order of the request
_BULK_LIMIT = 1000
_LEGACY_FILE = re.compile(r'rawfiles/([0-9a-f]{64}\.[a-z0-9]{1,8})') # Files of the first version, kept in rawfiles/ itself
_DATA_URL = re.compile(r'data:([\w.+/-]+);base64,(.*)', re.DOTALL)
_BODY_LIMIT = 25 * 1024 * 1024 # Bytes of a request body, nothing of the apps comes close
_DOC_PATHS = ('/docs', '/redoc', '/openapi.json', '/docs/oauth2-redirect')

class HSDB(ApplicationUnit):
    """
    Server unit of one named database. Use the `hsdb` registry below instead of creating it directly.
    """
    def __init__(self,
                 name:str,
                 models:List[type],
                 host:str='127.0.0.1',
                 port:int=None,
                 *,
                 cold_mode:bool=False,
                 cors_origins:str=None,
                 root_path:str=None,
                 tenancy:Tenancy=None,
                 admin:Admin=None) -> None:
        # Embedded in someone else's process: no dashboard, no Redis, no background units
        super().__init__(name,
                         backend_host=host,
                         backend_port=port,
                         include_dashboard=False,
                         include_rax=False,
                         include_service=False,
                         include_socket=False,
                         log_level='warning',
                         verbose_logging=False)
        self.backend.daemon = True # A non-daemon backend thread would keep the host process alive on exit
        self._tenancy = tenancy
        self._admin = admin or (tenancy.admin if tenancy else None)
        # The interactive API docs list every route and model of the database, nobody needs them in a deployment
        self.app.router.routes = [route for route in self.app.router.routes if getattr(route, 'path', None) not in _DOC_PATHS]
        self.app.middleware('http')(self._limit_body)
        for model in models:
            if tenancy and tenancy.attribute not in model.schema()['attributes']:
                raise ValueError(f'{model.__name__} has no attribute "{tenancy.attribute}" to hold the owner of an entry '
                                 f'(HSDBModel has "user_id" already, a Tenancy with another attribute needs it on the model)')
        if cors_origins:
            self.app.add_middleware(CORSMiddleware, allow_origin_regex=cors_origins, allow_methods=['*'], allow_headers=['*'])
        self.hybrid_storage = HybridStorage(models=models, root_path=root_path, cold_mode=cold_mode, name=name)
        self._models = {model.__name__: model for model in models}
        for model in models:
            self.hybrid_storage.rf_handler.write_model(model)
        restored = self.hybrid_storage.restore()
        if restored:
            success(f'HSDB "{name}" restored {restored} entries from disk')
        if self.hybrid_storage.skipped:
            warn(f'HSDB "{name}": {self.hybrid_storage.skipped} entries could not be restored, a migration is probably missing')
        self._adopt_files()
        self._register_hsdb_routes()
        if self._admin:
            self._register_admin_routes()

    #############
    # Internals #
    #############

    def _setup_signal_handlers(self) -> None:
        pass # The default handlers would swallow Ctrl+C for the whole host process

    def _print_startup_banner(self) -> None:
        success(f'HSDB serving {len(self._models)} models on http://{self.backend_host}:{self.backend_port}')

    async def _limit_body(self, request:Request, call_next):
        declared = request.headers.get('content-length', '')
        if declared.isdigit() and int(declared) > _BODY_LIMIT:
            return JSONResponse({'detail': 'Request body too large'}, status_code=413)
        return await call_next(request)

    #############
    # Tenancy   #
    #############

    def _owner(self, request:Request) -> str|None:
        """
        The user of a request (401 if it does not say who it is), None for a database without tenancy.
        """
        return self._tenancy.resolve(request) if self._tenancy else None

    def _owns(self, entry:object, owner:str|None) -> bool:
        if owner is None:
            return True
        return getattr(getattr(entry, self._tenancy.attribute, None), '_value', None) == owner

    def _hide_owner(self, value:object) -> object:
        """
        The owner is the server's business, clients never see it (nor have to send it back).
        """
        if not self._tenancy:
            return value
        if isinstance(value, dict):
            return {key: self._hide_owner(item) for key, item in value.items() if key != self._tenancy.attribute}
        if isinstance(value, list):
            return [self._hide_owner(item) for item in value]
        return value

    def counts(self) -> dict:
        """
        Number of entries per model, for the host process (over HTTP the counts are not given out with tenancy).
        """
        return {name: model.count() for name, model in self._models.items()}

    def _model(self, name:str) -> type:
        if name not in self._models:
            raise HTTPException(404, f'Unknown model "{name}"')
        return self._models[name]

    def _entry(self, model_name:str, id:str, owner:str=None) -> object:
        model = self._model(model_name)
        try:
            entry = self.hybrid_storage.fetch_entry(id)
        except KeyError:
            raise HTTPException(404, f'No {model_name} with id "{id}"')
        if entry.model is not model or not self._owns(entry, owner): # Ids are global, so guard against cross-model and cross-user access
            raise HTTPException(404, f'No {model_name} with id "{id}"')
        return entry

    def _serialize(self, entry:object, request:Request, relations:bool=False) -> dict:
        flag = lambda key: request.query_params.get(key, '').lower() in ('1', 'true', 'yes')
        return self._hide_owner(entry.model.serialize(entry,
                                                      include_relations=flag('include_relations') or relations,
                                                      expand_relations=flag('expand_relations')))

    def _relations(self, model:type) -> dict:
        return model.schema()['relations']

    def _coerce(self, model:type, data:dict) -> dict:
        """
        JSON writes 8.0 as 8, which a float attribute would reject.
        """
        attributes = model.schema()['attributes']
        return {key: float(value) if attributes.get(key, {}).get('type') == 'float' and isinstance(value, int) and not isinstance(value, bool) else value
                for key, value in data.items()}

    def _check_types(self, model:type, data:dict) -> None:
        """
        A value of the wrong type would be stored as it is and the entry could not be loaded at the next start, so refuse it.
        """
        attributes = model._attribute_cache.get(model, {})
        for name, value in data.items():
            attribute = attributes.get(name)
            if not isinstance(attribute, HSDBAttribute):
                continue # Relations have their own check, unknown keys are ignored by the model
            if value is None:
                if attribute.required:
                    raise HTTPException(400, f'{name} is required')
                continue
            expected = typing.get_origin(attribute.type) or attribute.type
            if isinstance(expected, type) and (not isinstance(value, expected) or (expected is not bool and isinstance(value, bool) and expected is int)):
                raise HTTPException(400, f'{name} must be of type {expected.__name__}')

    def _check_relations(self, model:type, data:dict, owner:str=None) -> None:
        """
        Relation values are ids of existing entries of the target model, null unsets an optional relation.
        """
        for name, relation in self._relations(model).items():
            if name not in data:
                continue
            if data[name] is None and not relation['required']:
                continue
            target = self._models.get(relation['target_model'])
            try:
                found = self.hybrid_storage.fetch_entry(data[name])
            except (KeyError, TypeError):
                found = None
            if found is None or (target and found.model is not target) or not self._owns(found, owner):
                raise HTTPException(400, f'{name} must be the id of an existing {relation["target_model"]}')

    def _adopt_files(self) -> None:
        """
        Entries written before an attribute became a file attribute still hold a data URL (or the path of a first version file):
        move that content into the file folder of the attribute, so no data has to be thrown away when a model changes.
        """
        if self.hybrid_storage.rf_handler.cold_mode:
            return
        adopted, done = 0, set()
        for model in self._models.values():
            fields = self._raw_fields(model)
            try:
                entries = HSDBQuery.from_params(model, {}).collect() if fields else []
            except KeyError:
                continue
            for entry in entries:
                row = model.serialize(entry)
                patch, old_files = {}, []
                for name in fields:
                    value = row.get(name)
                    legacy = isinstance(value, str) and _LEGACY_FILE.fullmatch(value)
                    if legacy:
                        absolute_path = self.hybrid_storage.rf_handler.fs.rawfiles.path + '/' + legacy.group(1)
                        old_files.append(absolute_path)
                        extension = legacy.group(1).rsplit('.', 1)[1]
                        with open(absolute_path, 'rb') as handle:
                            patch[name] = HSDBRawFile.encode(handle.read(), (raw_file_type_of_extension(extension) or octet_stream).mime)
                    elif isinstance(value, str) and value.startswith('data:'):
                        patch[name] = value
                try:
                    if patch:
                        self._store_files(model, patch)
                        self.hybrid_storage.update_entry(row['id'], patch)
                        adopted += 1
                        done.update(old_files)
                except Exception as exc:
                    warn(f'HSDB "{self.name}": could not move the files of {model.__name__} {row.get("id")}: {exc}')
        for old_file in done:
            os.remove(old_file) # Entries may share one, so only when all are moved
        if adopted:
            success(f'HSDB "{self.name}" moved the files of {adopted} entries into rawfiles/')

    def _raw_fields(self, model:type) -> dict:
        return {name: spec['raw_file'] for name, spec in model.schema()['attributes'].items() if spec.get('raw_file')}

    def _decode_file(self, name:str, spec:dict, value:object) -> tuple:
        """
        The bytes and content type of a file attribute value: {type, data: base64} or a "data:<type>;base64,..." string.
        """
        if isinstance(value, dict):
            content_type, encoded = value.get('type'), value.get('data')
        elif isinstance(value, str) and (match := _DATA_URL.fullmatch(value)):
            content_type, encoded = match.groups()
        else:
            raise HTTPException(400, f'{name} takes {{type, data}} (base64), a data URL, the path of its current file or null')
        if not isinstance(encoded, str) or not isinstance(content_type, str):
            raise HTTPException(400, f'{name} needs a "type" and base64 "data"')
        content_type = content_type.lower()
        if not HSDBRawFile.accepts(spec, content_type):
            raise HTTPException(415, f'{name} does not accept "{content_type}", expected {spec["types"]}')
        try:
            data = base64.b64decode(encoded, validate=True)
        except ValueError:
            raise HTTPException(400, f'{name} is not valid base64')
        if not data:
            raise HTTPException(400, f'{name} is empty')
        if not HSDBRawFile.matches(content_type, data):
            raise HTTPException(415, f'{name} is not a "{content_type}" file')
        if len(data) > spec['max_bytes']:
            raise HTTPException(413, f'{name} may be {spec["max_bytes"] // 1024} KB at most')
        return data, content_type

    def _store_files(self, model:type, data:dict, current:dict=None) -> None:
        """
        Replaces the uploads in `data` by the paths of the stored files. The path an entry has already is kept as it is.
        """
        for name, spec in self._raw_fields(model).items():
            value = data.get(name)
            if value in (None, '') or value == (current or {}).get(name):
                continue # No file, or the one the entry has
            if isinstance(value, str) and self.hybrid_storage.rf_handler.raw_file_path(value) and value.split('/')[1] == name:
                continue # The path of a file that is there already
            if self.hybrid_storage.rf_handler.cold_mode:
                raise HTTPException(501, 'Cold-mode databases have no files')
            content, content_type = self._decode_file(name, spec, value)
            data[name] = self.hybrid_storage.rf_handler.write_raw_file(content, raw_file_type(content_type).extension, name)

    def _release_files(self, paths:list) -> None:
        """
        Deletes the files of `paths` that no entry points to anymore.
        """
        paths = {file for file in paths if file}
        if not paths:
            return
        for model in self._models.values():
            fields = self._raw_fields(model)
            if not fields:
                continue
            try:
                entries = HSDBQuery.from_params(model, {}).collect()
            except KeyError:
                continue
            for entry in entries:
                row = model.serialize(entry)
                paths -= {row.get(name) for name in fields}
        for file in paths:
            self.hybrid_storage.rf_handler.delete_raw_file(file)

    def _hide_schema_owner(self, schema:dict) -> dict:
        if not self._tenancy:
            return schema
        attributes = {name: spec for name, spec in schema['attributes'].items() if name != self._tenancy.attribute}
        return {**schema, 'attributes': attributes}

    def _files_of_owner(self, owner:str) -> set:
        """
        The paths of the files the entries of a user point to.
        """
        files = set()
        for model in self._models.values():
            fields = self._raw_fields(model)
            if not fields:
                continue
            try:
                entries = HSDBQuery.from_params(model, {}).collect()
            except KeyError:
                continue
            for entry in entries:
                if self._owns(entry, owner):
                    row = model.serialize(entry)
                    files.update(row.get(name) for name in fields)
        return files

    def _files_of(self, entry:object) -> list:
        row = entry.model.serialize(entry)
        return [row.get(name) for name in self._raw_fields(entry.model)]

    def _create_entry(self, model:str, data:dict, owner:str=None) -> dict:
        model_class = self._model(model)
        data = self._coerce(model_class, data)
        if owner:
            data[self._tenancy.attribute] = owner # Whatever the client sent is replaced
        entry_id = data.pop('id', None) # Optional: lets the client use its own id as the entry id
        if entry_id is not None:
            if not isinstance(entry_id, str) or not _ENTRY_ID.fullmatch(entry_id):
                raise HTTPException(400, 'id may only contain letters, digits, "_" and "-" (max 128)')
            try:
                self.hybrid_storage.fetch_entry(entry_id)
                raise HTTPException(409, f'An entry with id "{entry_id}" already exists')
            except KeyError:
                pass
        self._check_relations(model_class, data, owner)
        self._store_files(model_class, data)
        # Cold mode never yields a file, which create_entry would report as a failed write (410)
        entry, return_code = self.hybrid_storage.create_entry(model_class, data, write=not self.hybrid_storage.rf_handler.cold_mode, entry_id=entry_id)
        if return_code != 200:
            raise HTTPException(return_code, 'Entry could not be created, see server log')
        return self._hide_owner(entry)

    def _update_entry(self, model:str, id:str, data:dict, owner:str=None) -> object:
        before = self._entry(model, id, owner)
        read_only = _COMPUTED + ((self._tenancy.attribute,) if self._tenancy else ())
        data = self._coerce(self._model(model), {key: value for key, value in data.items() if key not in read_only}) # Computed fields and the owner are not client-writable
        self._check_types(self._model(model), data)
        self._check_relations(self._model(model), data, owner)
        files = self._files_of(before)
        self._store_files(self._model(model), data, before.model.serialize(before))
        entry, return_code = self.hybrid_storage.update_entry(id, data)
        if return_code != 200:
            raise HTTPException(return_code, 'Entry could not be updated, see server log')
        self._release_files(files)
        return entry

    def _delete_entry(self, model:str, id:str, owner:str=None) -> dict:
        files = self._files_of(self._entry(model, id, owner))
        self.hybrid_storage.delete_entry(id)
        self._release_files(files)
        return {'deleted': True, 'id': id}

    def _bulk_item(self, model:str, action:str, item:object, owner:str=None) -> dict:
        """
        One operation of a bulk request. A failing item only reports its own error, the others are still applied.
        """
        try:
            if action == 'create':
                return {'ok': True, 'data': self._create_entry(model, item, owner)}
            if action == 'update':
                entry = self._update_entry(model, item['id'], item['data'], owner)
                return {'ok': True, 'data': self._hide_owner(entry.model.serialize(entry))}
            return {'ok': True, 'data': self._delete_entry(model, item, owner)}
        except HTTPException as exc:
            return {'ok': False, 'status': exc.status_code, 'error': exc.detail}
        except (KeyError, TypeError, AttributeError, ValueError):
            return {'ok': False, 'status': 400, 'error': f'Malformed {action} item'}

    def _register_hsdb_routes(self) -> None:
        def info() -> dict:
            # Anybody may ask whether the server is up, with tenancy the sizes of the tables are nobody's business
            return {'service': 'hsdb',
                    'name': self.name,
                    'pid': os.getpid(),
                    'models': {} if self._tenancy else self.counts()}

        def schema(request:Request) -> dict:
            self._owner(request)
            return {name: self._hide_schema_owner(model.schema()) for name, model in self._models.items()}

        def query(model:str, request:Request) -> list:
            owner = self._owner(request)
            model_class = self._model(model)
            relations = self._relations(model_class)
            params = dict(request.query_params)
            if owner:
                params.pop(self._tenancy.attribute, None)
            fields = params.pop('fields', None) # HSDBQuery's own 'fields' only supports one field and yields non-models
            # ?<relation>=<id> filters by the related entry, HSDBQuery cannot compare relations
            relation_filters = {name: params.pop(name) for name in list(params) if name in relations}
            wanted = ['id', *fields.split(',')] if fields else None
            with_relations = bool(relation_filters) or bool(wanted and set(wanted) & set(relations))
            try:
                entries = HSDBQuery.from_params(model_class, params).collect()
            except KeyError: # HSDBQuery raises on a completely empty database
                entries = []
            entries = [entry for entry in entries if self._owns(entry, owner)]
            rows = [self._serialize(entry, request, relations=with_relations) for entry in entries]
            rows = [row for row in rows if all(row.get(name) == value for name, value in relation_filters.items())]
            if wanted:
                rows = [{key: row[key] for key in wanted if key in row} for row in rows]
            return rows

        def create(model:str, data:dict, request:Request) -> dict:
            return self._create_entry(model, data, self._owner(request))

        def get_one(model:str, id:str, request:Request) -> dict:
            return self._serialize(self._entry(model, id, self._owner(request)), request)

        def update(model:str, id:str, data:dict, request:Request) -> dict:
            return self._serialize(self._update_entry(model, id, data, self._owner(request)), request)

        def delete(model:str, id:str, request:Request) -> dict:
            return self._delete_entry(model, id, self._owner(request))

        def bulk(model:str, body:dict, request:Request) -> dict:
            owner = self._owner(request)
            self._model(model)
            unknown = set(body) - set(_BULK_ACTIONS)
            if unknown:
                raise HTTPException(400, f'Unknown bulk actions {sorted(unknown)}, expected {list(_BULK_ACTIONS)}')
            if sum(len(body.get(action) or []) for action in _BULK_ACTIONS) > _BULK_LIMIT:
                raise HTTPException(413, f'At most {_BULK_LIMIT} operations per bulk request')
            return {action: [self._bulk_item(model, action, item, owner) for item in body.get(action) or []] for action in _BULK_ACTIONS}

        def get_file(folder:str, name:str, request:Request) -> FileResponse:
            owner = self._owner(request)
            if owner and f'rawfiles/{folder}/{name}' not in self._files_of_owner(owner):
                raise HTTPException(404, 'No such file')
            absolute_path = self.hybrid_storage.rf_handler.raw_file_path(f'rawfiles/{folder}/{name}')
            if not absolute_path:
                raise HTTPException(404, 'No such file')
            extension = name.rsplit('.', 1)[1]
            media_type = (raw_file_type_of_extension(extension) or octet_stream).mime
            # Named by its content, so it never changes
            cache = 'private' if owner else 'public' # Shared caches must not hand a file to someone who may not have it
            return FileResponse(absolute_path, media_type=media_type, headers={'Cache-Control': f'{cache}, max-age=31536000, immutable'})

        # Plain functions on purpose: FastAPI runs them in its threadpool, so big queries don't block the event loop
        # Files are written through the attributes of a model; this only reads them (the path of an attribute value is /hsdb/<path>)
        self.add_route('/hsdb/rawfiles/{folder}/{name}', get_file)
        self.add_route('/hsdb', info)
        self.add_route('/hsdb/schema', schema) # Before /hsdb/{model}, which would otherwise swallow it
        self.add_route('/hsdb/{model}', query)
        self.add_route('/hsdb/{model}', create, methods=['POST'])
        self.add_route('/hsdb/{model}/bulk', bulk, methods=['POST']) # POST only, so it never collides with an entry whose id is "bulk"
        self.add_route('/hsdb/{model}/{id}', get_one)
        self.add_route('/hsdb/{model}/{id}', update, methods=['PATCH'])
        self.add_route('/hsdb/{model}/{id}', delete, methods=['DELETE'])

    #################
    # Administration #
    #################

    def _admin_row(self, entry:object) -> dict:
        # Unlike for the users of an app, the owner is part of what an administrator sees
        return entry.model.serialize(entry, include_relations=True)

    def _admin_entries(self, model_class:type) -> list:
        try:
            return HSDBQuery.from_params(model_class, {}).collect()
        except KeyError: # HSDBQuery raises on a completely empty database
            return []

    def _admin_owner(self, entry:object) -> str|None:
        return getattr(getattr(entry, self._tenancy.attribute, None), '_value', None) if self._tenancy else None

    def _register_admin_routes(self) -> None:
        """
        /hsdb-admin: every entry of every user, for the administrator of the database (see Admin). Not meant to be reached by
        browsers directly, homepie's auth server calls it with an admin assertion that it only signs for its administrators.
        """
        admin = self._admin

        def writable(request:Request) -> str:
            administrator = admin.resolve(request)
            if admin.read_only:
                raise HTTPException(403, 'This database is read-only')
            return administrator

        def overview(request:Request) -> dict:
            admin.resolve(request)
            models = {}
            for name, model in self._models.items():
                try:
                    count = model.count()
                except KeyError:
                    count = 0
                models[name] = {'count': count, 'schema': model.schema()}
            return {'name': self.name,
                    'owner_attribute': self._tenancy.attribute if self._tenancy else None,
                    'read_only': admin.read_only,
                    'models': models}

        def entries(model:str, request:Request, limit:int=50, offset:int=0, q:str='', owner:str='') -> dict:
            admin.resolve(request)
            model_class = self._model(model)
            if not 1 <= limit <= 200 or offset < 0:
                raise HTTPException(400, 'limit is 1-200 and offset at least 0')
            found = self._admin_entries(model_class)
            if owner:
                found = [entry for entry in found if self._admin_owner(entry) == owner]
            # Newest first; the values may be of different types, so compare their text
            found.sort(key=lambda entry: str(getattr(getattr(entry, 'created_at', None), '_value', '')), reverse=True)
            if q:
                needle = q.lower()
                found = [entry for entry in found if needle in json.dumps(self._admin_row(entry), default=str).lower()]
            page = found[offset:offset + limit]
            return {'limit': limit, 'offset': offset, 'rows': [self._admin_row(entry) for entry in page], 'total': len(found)}

        def update(model:str, id:str, data:dict, request:Request) -> dict:
            administrator = writable(request)
            owner = self._admin_owner(self._entry(model, id))
            try:
                entry = self._update_entry(model, id, data, owner) # Relations stay within the user the entry belongs to
            except (TypeError, ValueError, AttributeError) as exc:
                raise HTTPException(400, f'Invalid value: {exc}')
            log(f'HSDB "{self.name}": administrator {administrator} changed {model} {id}: {sorted(data)}')
            return self._admin_row(entry)

        def delete(model:str, id:str, request:Request) -> dict:
            administrator = writable(request)
            owner = self._admin_owner(self._entry(model, id))
            result = self._delete_entry(model, id, owner)
            log(f'HSDB "{self.name}": administrator {administrator} deleted {model} {id}')
            return result

        def owners(request:Request) -> dict:
            admin.resolve(request)
            found = {}
            for name, model_class in self._models.items():
                for entry in self._admin_entries(model_class):
                    counts = found.setdefault(self._admin_owner(entry) or '', {}) # '': entries without an owner
                    counts[name] = counts.get(name, 0) + 1
            return {'owners': found}

        def purge(data:dict, request:Request) -> dict:
            administrator = writable(request)
            wanted = data.get('owners')
            if not isinstance(wanted, list) or not wanted or not all(isinstance(owner, str) and owner for owner in wanted):
                raise HTTPException(400, 'owners is a list of user ids')
            wanted = set(wanted)
            deleted = {}
            for name, model_class in self._models.items():
                found = [entry for entry in self._admin_entries(model_class) if self._admin_owner(entry) in wanted]
                for entry in found:
                    self._delete_entry(name, entry.id, self._admin_owner(entry))
                if found:
                    deleted[name] = len(found)
            log(f'HSDB "{self.name}": administrator {administrator} deleted everything of {len(wanted)} user(s): {deleted}')
            return {'deleted': deleted}

        def bulk_delete(model:str, data:dict, request:Request) -> dict:
            administrator = writable(request)
            self._model(model)
            ids = data.get('ids')
            if not isinstance(ids, list) or not 0 < len(ids) <= 500 or not all(isinstance(entry_id, str) for entry_id in ids):
                raise HTTPException(400, 'ids is a list of 1-500 entry ids')
            deleted, failed = 0, []
            for entry_id in ids:
                try:
                    self._delete_entry(model, entry_id, self._admin_owner(self._entry(model, entry_id)))
                    deleted += 1
                except HTTPException as exc:
                    failed.append({'id': entry_id, 'error': exc.detail})
            log(f'HSDB "{self.name}": administrator {administrator} deleted {deleted} {model} entries')
            return {'deleted': deleted, 'failed': failed}

        self.add_route('/hsdb-admin', overview)
        self.add_route('/hsdb-admin/owners', owners) # Before /hsdb-admin/{model}, which would otherwise swallow it
        self.add_route('/hsdb-admin/purge', purge, methods=['POST'])
        self.add_route('/hsdb-admin/{model}/bulk-delete', bulk_delete, methods=['POST'])
        self.add_route('/hsdb-admin/{model}', entries)
        self.add_route('/hsdb-admin/{model}/{id}', update, methods=['PATCH'])
        self.add_route('/hsdb-admin/{model}/{id}', delete, methods=['DELETE'])

    ##############
    # Public API #
    ##############

class _HSDBRegistry:
    """
    Entry point exposed as `hsdb`. A database is identified by its name; the host process of a name
    holds an flock on <db folder>/runtime/server.lock and publishes host/port in <db folder>/runtime/server.json.
    Cold databases use no files: an abstract unix socket as lock and default_port(name) as port.
    One process can host one database (HybridStorage is a per-process singleton) but connect to many.
    """
    def __init__(self) -> None:
        self._clients = {}
        self._hosted = None

    def __getitem__(self, name:str) -> HSDBClient:
        return self.connect(name)

    def connect(self, name:str, *, root_path:str=None, wait:float=0.0) -> HSDBClient:
        """
        Client for a running database; waits up to `wait` seconds for it to appear.
        """
        if name not in self._clients:
            self._clients[name] = HSDBClient.discover(name, root_path, wait)
        return self._clients[name]

    def init(self,
             name:str,
             models:List[type],
             *,
             cold_mode:bool=False,
             cors_origins:str=None,
             host:str='127.0.0.1',
             migrations_cold_mode:bool=None,
             migrations_path:str=None,
             port:int=None,
             root_path:str=None,
             startup_timeout:float=10.0,
             tenancy:Tenancy=None,
             admin:Admin=None) -> HSDBClient:
        """
        Host the database `name` in this process, or connect if another process already does.
        Returns a client either way; `client.server` is set only for the host. `cors_origins` is a regex of
        browser origins allowed to call the server (none by default, i.e. no CORS headers). With `tenancy` (see
        teatype.db.hsdb.tenancy) every entry belongs to a user and a request only reaches its own entries. `admin` (default: the
        admin of the tenancy) opens /hsdb-admin, which shows and changes the entries of all users to the administrator.
        Pending migrations from `migrations_path` (default: folder "migrations" next to the calling script, relative paths
        are relative to it) run before the server starts, `migrations_cold_mode` (default: env HSDB_MIGRATIONS_COLD_MODE)
        only simulates them. Cold-mode databases have nothing on disk and never migrate.
        """
        if name in self._clients:
            return self._clients[name]
        if self._hosted:
            raise RuntimeError(f'This process already hosts "{self._hosted}", one hosted database per process')

        if cold_mode:
            # Memory only: no files at all, so the lock is an abstract unix socket and the port derives from the name
            if port is not None:
                raise ValueError('Cold-mode databases are found via their name-derived port, do not pass a port')
            port = default_port(name)
            lock = socket.socket(socket.AF_UNIX)
            try:
                lock.bind(f'\0hsdb:{name}') # Released by the OS when this process dies
            except OSError:
                lock.close()
                return self.connect(name, root_path=root_path, wait=startup_timeout)
            info_file = None
        else:
            directory = database_path(name, root_path)
            runtime = os.path.join(directory, 'runtime')
            os.makedirs(runtime, exist_ok=True)
            lock = open(os.path.join(runtime, 'server.lock'), 'w')
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB) # Released by the OS when this process dies
            except BlockingIOError:
                lock.close()
                return self.connect(name, root_path=root_path, wait=startup_timeout)
            info_file = os.path.join(runtime, 'server.json')
            with contextlib.suppress(FileNotFoundError):
                os.remove(info_file) # Left over from a crashed host
            if migrations_cold_mode is None:
                migrations_cold_mode = env.get('HSDB_MIGRATIONS_COLD_MODE', '').lower() in ('1', 'true', 'yes', 'on')
            try: # Only the lock holder migrates, on the raw files before HybridStorage.restore() reads them
                HSDBMigrator(directory, os.path.join(path.caller_parent(skip_call_stacks=1), migrations_path or 'migrations'),
                             models, cold_mode=migrations_cold_mode).run()
            except BaseException:
                lock.close()
                raise

        server = HSDB.create(name=name, models=models, host=host, port=port, cold_mode=cold_mode, cors_origins=cors_origins, root_path=root_path, tenancy=tenancy, admin=admin)
        server.start()
        probe = HSDBClient(host, server.backend_port)
        deadline = time.monotonic() + startup_timeout
        while not probe.ping() and time.monotonic() < deadline:
            time.sleep(0.05)
        if not server.backend.adapter.is_running():
            raise RuntimeError(f'HSDB "{name}" did not come up on {host}:{server.backend_port}')

        server.lock = lock # Keep the lock for the lifetime of the process
        if info_file:
            with open(info_file, 'w') as file:
                json.dump({'name': name, 'host': host, 'port': server.backend_port, 'pid': os.getpid()}, file)
            def unpublish() -> None:
                with contextlib.suppress(FileNotFoundError):
                    os.remove(info_file)
            atexit.register(unpublish)

        client = HSDBClient.discover(name, root_path)
        client.server = server
        self._hosted = name
        self._clients[name] = client
        return client

hsdb = _HSDBRegistry()