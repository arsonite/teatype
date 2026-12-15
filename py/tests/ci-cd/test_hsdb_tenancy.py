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
import os

# Third-party imports
import pytest
from fastapi.testclient import TestClient
from teatype.db.hsdb.core import HSDBAttribute, HSDBModel, HSDBRelation
from teatype.db.hsdb.tenancy import ADMIN_ASSERTION_VERSION, Admin, Tenancy, sign_assertion, signed_header_admin, signed_header_owner, verify_assertion
from teatype.io.tempdir import tempdir
from teatype.modulo.hsdb import HSDB

# All data lives in a gitignored folder next to this file, never in /var/lib or /tmp
_SCRATCH = os.path.join(os.path.dirname(__file__), 'dist')
KEY = b'test-key'

class Folder(HSDBModel):
    name = HSDBAttribute(str, required=True)

class Note(HSDBModel):
    title = HSDBAttribute(str, required=True)

Note.folder = HSDBRelation.ManyToOne(Folder)

def _as(user:str) -> dict:
    return {'X-Homepie-Assertion': sign_assertion(KEY, user)}

@pytest.fixture
def api():
    with tempdir(_SCRATCH) as folder:
        key_file = os.path.join(folder, 'assertion.key')
        with open(key_file, 'w') as handle:
            handle.write(KEY.decode() + '\n')
        server = HSDB.create(name='tenancy', models=[Folder, Note], port=18998, root_path=folder, tenancy=signed_header_owner(key_file))
        yield TestClient(server.app), server

def test_assertion_vector_matches_the_homepie_auth_server():
    # The same vector is in homepie/server/tests/test_auth.py
    token = 'v1.user123.1060.dd0b5225c22139243bead6f12cca9cd6e11c5f0d3382c79b87867f8e2d98899c'
    assert sign_assertion(b'contract-key', 'user123', now=1000) == token
    assert verify_assertion(b'contract-key', token, now=1059) == 'user123'
    assert verify_assertion(b'contract-key', token, now=1060) is None
    assert verify_assertion(b'contract-key', token.replace('user123', 'someone'), now=1000) is None

def test_admin_assertion_vector_matches_the_homepie_auth_server():
    token = 'admin1.user123.1030.ea3173eea7d046d827c7e0a7c320f0d01076973b3f2e74a36c8426279b96defe'
    assert sign_assertion(b'contract-key', 'user123', ttl=30, now=1000, version=ADMIN_ASSERTION_VERSION) == token
    assert verify_assertion(b'contract-key', token, now=1029, version=ADMIN_ASSERTION_VERSION) == 'user123'
    assert verify_assertion(b'contract-key', token, now=1029) is None # Not valid as the assertion of a user

def test_requests_without_valid_assertion_get_401(api):
    client, _ = api
    assert client.get('/hsdb/Note').status_code == 401
    assert client.get('/hsdb/Note', headers={'X-Homepie-Assertion': 'v1.alice.9999999999.00'}).status_code == 401
    assert client.get('/hsdb/Note', headers={'X-Homepie-Assertion': sign_assertion(b'another-key', 'alice')}).status_code == 401
    assert client.get('/hsdb/Note', headers={'X-Homepie-Assertion': sign_assertion(KEY, 'alice', now=0)}).status_code == 401
    assert client.get('/hsdb/schema').status_code == 401

def test_users_only_see_and_change_their_own_entries(api):
    client, _ = api
    note = client.post('/hsdb/Note', json={'title': 'private', 'user_id': 'bob'}, headers=_as('alice')).json()
    assert 'user_id' not in note # The owner is not part of the data clients see

    assert client.get('/hsdb/Note', headers=_as('alice')).json()[0]['title'] == 'private'
    assert client.get('/hsdb/Note', headers=_as('bob')).json() == []
    assert client.get('/hsdb/Note?user_id=alice', headers=_as('bob')).json() == []
    assert client.get(f'/hsdb/Note/{note["id"]}', headers=_as('bob')).status_code == 404
    assert client.patch(f'/hsdb/Note/{note["id"]}', json={'title': 'hacked'}, headers=_as('bob')).status_code == 404
    assert client.delete(f'/hsdb/Note/{note["id"]}', headers=_as('bob')).status_code == 404
    bulk = client.post('/hsdb/Note/bulk', json={'update': [{'id': note['id'], 'data': {'title': 'x'}}], 'delete': [note['id']]}, headers=_as('bob')).json()
    assert [item['status'] for item in bulk['update'] + bulk['delete']] == [404, 404]
    assert client.get(f'/hsdb/Note/{note["id"]}', headers=_as('alice')).json()['title'] == 'private'

def test_the_owner_cannot_be_chosen_or_changed(api):
    client, server = api
    note = client.post('/hsdb/Note', json={'title': 'mine', 'user_id': 'bob'}, headers=_as('alice')).json()
    assert [row['title'] for row in client.get('/hsdb/Note', headers=_as('bob')).json()] == []
    client.patch(f'/hsdb/Note/{note["id"]}', json={'user_id': 'bob', 'title': 'still mine'}, headers=_as('alice'))
    assert client.get(f'/hsdb/Note/{note["id"]}', headers=_as('alice')).json()['title'] == 'still mine'
    assert client.get(f'/hsdb/Note/{note["id"]}', headers=_as('bob')).status_code == 404

def test_relations_cannot_point_to_entries_of_others(api):
    client, _ = api
    folder = client.post('/hsdb/Folder', json={'name': 'alice folder'}, headers=_as('alice')).json()
    assert client.post('/hsdb/Note', json={'title': 'x', 'folder': folder['id']}, headers=_as('bob')).status_code == 400
    assert client.post('/hsdb/Note', json={'title': 'x', 'folder': folder['id']}, headers=_as('alice')).status_code == 200

def test_schema_and_info_do_not_give_anything_away(api):
    client, _ = api
    client.post('/hsdb/Note', json={'title': 'x'}, headers=_as('alice'))
    assert client.get('/hsdb').json()['models'] == {}
    assert 'user_id' not in client.get('/hsdb/schema', headers=_as('bob')).json()['Note']['attributes']

def test_docs_are_off_and_big_bodies_are_refused(api):
    client, _ = api
    assert client.get('/docs').status_code == 404
    assert client.get('/openapi.json').status_code == 404
    assert client.post('/hsdb/Note', content=b'x', headers={**_as('alice'), 'Content-Length': str(26 * 1024 * 1024)}).status_code == 413

def test_a_tenancy_with_an_attribute_the_models_lack_is_refused():
    with tempdir(_SCRATCH) as folder:
        with pytest.raises(ValueError, match='owner'):
            HSDB.create(name='tenancy-bad', models=[Folder], port=18997, root_path=folder, tenancy=Tenancy(lambda request: 'alice', attribute='owner'))


def _admin(user:str='root', key:bytes=KEY) -> dict:
    return {'X-Homepie-Admin-Assertion': sign_assertion(key, user, version=ADMIN_ASSERTION_VERSION)}

def _seed(client:TestClient) -> tuple:
    alice = client.post('/hsdb/Folder', json={'name': 'a'}, headers=_as('alice')).json()['id']
    bob = client.post('/hsdb/Folder', json={'name': 'b'}, headers=_as('bob')).json()['id']
    return alice, bob

def test_admin_routes_need_an_admin_assertion_not_a_user_one(api):
    client, _ = api
    _seed(client)
    assert client.get('/hsdb-admin').status_code == 401
    assert client.get('/hsdb-admin/Folder', headers=_as('alice')).status_code == 401 # An ordinary assertion is not an admin one
    assert client.get('/hsdb-admin/Folder', headers={'X-Homepie-Admin-Assertion': sign_assertion(KEY, 'alice')}).status_code == 401 # Neither with the header swapped
    assert client.get('/hsdb-admin/Folder', headers=_admin(key=b'another-key')).status_code == 401
    assert client.get('/hsdb/Folder', headers=_admin()).status_code == 401 # And the admin one is no user
    assert client.get('/hsdb-admin/Folder', headers=_admin()).status_code == 200

def test_admin_sees_the_entries_of_all_users_with_their_owner(api):
    client, _ = api # The server of a test process keeps the entries of the earlier tests, so this one has its own users
    erin = client.post('/hsdb/Folder', json={'name': 'erin-folder'}, headers=_as('erin')).json()['id']
    frank = client.post('/hsdb/Folder', json={'name': 'frank-folder'}, headers=_as('frank')).json()['id']
    everything = client.get('/hsdb-admin/Folder?limit=200', headers=_admin()).json()['rows']
    assert {row['id']: row['user_id'] for row in everything if row['id'] in (erin, frank)} == {erin: 'erin', frank: 'frank'}
    assert [row['id'] for row in client.get('/hsdb-admin/Folder?owner=frank', headers=_admin()).json()['rows']] == [frank]
    assert [row['id'] for row in client.get('/hsdb-admin/Folder?q=ERIN-FOLDER', headers=_admin()).json()['rows']] == [erin]
    assert client.get('/hsdb-admin/Folder?limit=200', headers=_admin()).json()['total'] >= 2
    assert len(client.get('/hsdb-admin/Folder?limit=1', headers=_admin()).json()['rows']) == 1
    assert client.get('/hsdb-admin/Folder?limit=0', headers=_admin()).status_code == 400
    overview = client.get('/hsdb-admin', headers=_admin()).json()
    assert overview['models']['Folder']['count'] >= 2 and overview['read_only'] is False

def test_admin_changes_and_deletes_any_entry_but_not_its_owner(api):
    client, _ = api
    alice, _ = _seed(client)
    changed = client.patch(f'/hsdb-admin/Folder/{alice}', json={'name': 'renamed', 'user_id': 'bob'}, headers=_admin())
    assert changed.status_code == 200 and changed.json()['name'] == 'renamed' and changed.json()['user_id'] == 'alice'
    assert client.get(f'/hsdb/Folder/{alice}', headers=_as('alice')).json()['name'] == 'renamed'
    assert client.patch(f'/hsdb-admin/Folder/{alice}', json={'name': 5}, headers=_admin()).status_code == 400
    assert client.patch(f'/hsdb/Folder/{alice}', json={'name': None}, headers=_as('alice')).status_code == 400 # The apps' own API refuses it as well
    assert client.delete(f'/hsdb-admin/Folder/{alice}', headers=_admin()).json()['deleted'] is True
    assert client.get(f'/hsdb/Folder/{alice}', headers=_as('alice')).status_code == 404
    assert client.delete(f'/hsdb-admin/Folder/{alice}', headers=_admin()).status_code == 404

def test_admin_deletes_many_entries_at_once(api):
    client, _ = api
    ids = [client.post('/hsdb/Folder', json={'name': f'bulk-{number}'}, headers=_as('gina')).json()['id'] for number in range(3)]
    answer = client.post('/hsdb-admin/Folder/bulk-delete', json={'ids': [*ids[:2], 'missing']}, headers=_admin()).json()
    assert answer['deleted'] == 2 and [failure['id'] for failure in answer['failed']] == ['missing']
    assert [row['id'] for row in client.get('/hsdb-admin/Folder?owner=gina', headers=_admin()).json()['rows']] == [ids[2]]
    assert client.post('/hsdb-admin/Folder/bulk-delete', json={'ids': []}, headers=_admin()).status_code == 400
    assert client.post('/hsdb-admin/Folder/bulk-delete', json={'ids': ids}, headers=_as('gina')).status_code == 401

def test_admin_removes_everything_of_a_user_across_models(api):
    client, _ = api
    folder = client.post('/hsdb/Folder', json={'name': 'purge-me'}, headers=_as('hank')).json()['id']
    client.post('/hsdb/Note', json={'title': 'purge-me', 'folder': folder}, headers=_as('hank'))
    keep = client.post('/hsdb/Folder', json={'name': 'keep-me'}, headers=_as('ivy')).json()['id']
    assert client.get('/hsdb-admin/owners', headers=_admin()).json()['owners']['hank'] == {'Folder': 1, 'Note': 1}
    assert client.post('/hsdb-admin/purge', json={'owners': []}, headers=_admin()).status_code == 400
    assert client.post('/hsdb-admin/purge', json={'owners': ['']}, headers=_admin()).status_code == 400 # Never the entries without owner
    assert client.post('/hsdb-admin/purge', json={'owners': ['hank']}, headers=_admin()).json() == {'deleted': {'Folder': 1, 'Note': 1}}
    assert 'hank' not in client.get('/hsdb-admin/owners', headers=_admin()).json()['owners']
    assert client.get(f'/hsdb/Folder/{keep}', headers=_as('ivy')).status_code == 200

def test_admin_keeps_relations_within_the_owner_of_the_entry(api):
    client, _ = api
    alice, bob = _seed(client)
    note = client.post('/hsdb/Note', json={'title': 't', 'folder': alice}, headers=_as('alice')).json()['id']
    assert client.patch(f'/hsdb-admin/Note/{note}', json={'folder': bob}, headers=_admin()).status_code == 400

def test_read_only_admin_can_look_but_not_touch(tmp_path):
    with tempdir(_SCRATCH) as folder:
        key_file = os.path.join(folder, 'assertion.key')
        with open(key_file, 'w') as handle:
            handle.write(KEY.decode())
        server = HSDB.create(name='readonly', models=[Folder, Note], port=18997, root_path=folder, admin=signed_header_admin(key_file, read_only=True))
        client = TestClient(server.app)
        created = client.post('/hsdb/Folder', json={'name': 'x'}).json()['id'] # Without tenancy the database is open to its own API
        assert created in [row['id'] for row in client.get('/hsdb-admin/Folder', headers=_admin()).json()['rows']]
        assert client.patch(f'/hsdb-admin/Folder/{created}', json={'name': 'y'}, headers=_admin()).status_code == 403
        assert client.delete(f'/hsdb-admin/Folder/{created}', headers=_admin()).status_code == 403
        assert client.post('/hsdb-admin/purge', json={'owners': ['x']}, headers=_admin()).status_code == 403
        assert client.post('/hsdb-admin/Folder/bulk-delete', json={'ids': [created]}, headers=_admin()).status_code == 403
        assert client.get('/hsdb-admin/Folder').status_code == 401

def test_a_database_without_admin_has_no_admin_routes():
    with tempdir(_SCRATCH) as folder:
        client = TestClient(HSDB.create(name='plain', models=[Folder], port=18996, root_path=folder).app)
        assert client.get('/hsdb-admin').status_code == 404
