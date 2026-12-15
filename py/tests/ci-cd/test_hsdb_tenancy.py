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
from teatype.db.hsdb.tenancy import sign_assertion, signed_header_owner, verify_assertion
from teatype.io.tempdir import tempdir
from teatype.modulo.hsdb import HSDB

# All data lives in a gitignored folder next to this file, never in /var/lib or /tmp
_SCRATCH = os.path.join(os.path.dirname(__file__), 'dist')
KEY = b'test-key'

class Folder(HSDBModel):
    name = HSDBAttribute(str, required=True)
    user_id = HSDBAttribute(str, required=True)

class Note(HSDBModel):
    title = HSDBAttribute(str, required=True)
    user_id = HSDBAttribute(str, required=True)

Note.folder = HSDBRelation.ManyToOne(Folder)

class NoOwner(HSDBModel):
    name = HSDBAttribute(str, required=True)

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

def test_models_without_the_owner_attribute_are_refused():
    with tempdir(_SCRATCH) as folder:
        with pytest.raises(ValueError, match='user_id'):
            HSDB.create(name='tenancy-bad', models=[NoOwner], port=18997, root_path=folder, tenancy=signed_header_owner(os.path.join(folder, 'none')))
