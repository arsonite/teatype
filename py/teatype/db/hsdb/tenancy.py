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
import hashlib
import hmac
import json
import os
import time
from typing import Callable

# Third-party imports
from fastapi import HTTPException, Request

"""
Multi-user databases: every entry belongs to one user, a request only ever sees and changes its own entries.

    hsdb.init('lockkliye', models=MODELS, tenancy=signed_header_owner('/var/lib/homepie/secrets/assertion.key'))

Every model has the attribute `user_id` already (HSDBModel, optional, so databases without tenancy ignore it). The server fills it in on create
(whatever the client sends is replaced), never lets it be written afterwards, does not show it in responses and answers 404
for entries of other users, as if they did not exist. A request that does not say who it is gets 401.

Who is asking comes from a `Tenancy`. `signed_header_owner` reads the identity assertion that homepie's auth server signs
and nginx forwards (see homepie/server/homepie_auth/assertion.py, the format is "v1.<user id>.<expires at>.<hmac sha256>").
It must never be taken from a plain header, anybody who can reach the port could write that.
"""

ASSERTION_VERSION = 'v1'
# The administrator's assertion has its own version, which the signature covers: an assertion of an ordinary user can never pass as one
ADMIN_ASSERTION_VERSION = 'admin1'

class Admin:
    """
    Who may use the administration routes (/hsdb-admin) of a database, which see and change the entries of all users.
    `resolve` returns the id of the administrator or raises HTTPException(401). A `read_only` database can be viewed but not
    changed, for data that is derived from somewhere else.
    """
    def __init__(self, resolve:Callable[[Request], str], read_only:bool=False) -> None:
        self.read_only = read_only
        self.resolve = resolve

class Tenancy:
    """
    How a database tells whose request it is. `resolve` returns the id of the user or raises HTTPException(401).
    `admin` (optional) decides who may use the administration routes.
    """
    def __init__(self, resolve:Callable[[Request], str], attribute:str='user_id', admin:Admin=None) -> None:
        self.admin = admin
        self.attribute = attribute
        self.resolve = resolve

def verify_assertion(key:bytes, token:str, now:float=None, version:str=ASSERTION_VERSION) -> str|None:
    """
    The user id of a valid, unexpired assertion, otherwise None.
    """
    parts = token.split('.')
    if len(parts) != 4 or parts[0] != version:
        return None
    version, user_id, expires, mac = parts
    expected = hmac.new(key, f'{version}.{user_id}.{expires}'.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(mac, expected) or not user_id:
        return None
    try:
        if (time.time() if now is None else now) >= int(expires):
            return None
    except ValueError:
        return None
    return user_id

def sign_assertion(key:bytes, user_id:str, ttl:int=60, now:float=None, version:str=ASSERTION_VERSION) -> str:
    """
    For tests and trusted tools, the auth server has its own copy of this.
    """
    payload = f'{version}.{user_id}.{int((time.time() if now is None else now) + ttl)}'
    return f'{payload}.{hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()}'

def _key_reader(key_file:str) -> Callable[[], bytes]:
    """
    The key of the file, read again when it changes. A missing file gives an empty key, which nobody can sign with.
    """
    cache = {'signature': None, 'key': b''}

    def key() -> bytes:
        try:
            stat = os.stat(key_file)
        except OSError:
            return b''
        signature = (stat.st_mtime_ns, stat.st_size)
        if signature != cache['signature']:
            with open(key_file, 'rb') as handle:
                cache.update(signature=signature, key=handle.read().strip())
        return cache['key']

    return key

def signed_header_admin(key_file:str, header:str='X-Homepie-Admin-Assertion', read_only:bool=False) -> Admin:
    """
    Administrator access from the admin assertion homepie's auth server signs for its administrators (never for anybody
    else) and sends from its own process, so it never reaches a browser. Without a valid one the routes answer 401.
    """
    key = _key_reader(key_file)

    def resolve(request:Request) -> str:
        secret = key()
        token = request.headers.get(header)
        user_id = verify_assertion(secret, token, version=ADMIN_ASSERTION_VERSION) if secret and token else None
        if not user_id:
            raise HTTPException(401, 'Not authenticated')
        return user_id

    return Admin(resolve, read_only=read_only)

def signed_header_owner(key_file:str, header:str='X-Homepie-Assertion', attribute:str='user_id', admin:bool=True) -> Tenancy:
    """
    Tenancy from an identity assertion in a request header. The key file is read again when it changes, a missing or empty
    key file means nobody gets in. The database also gets the administration routes for the admin assertion of the same key.
    """
    key = _key_reader(key_file)

    def resolve(request:Request) -> str:
        secret = key()
        token = request.headers.get(header)
        user_id = verify_assertion(secret, token) if secret and token else None
        if not user_id:
            raise HTTPException(401, 'Not authenticated')
        return user_id

    return Tenancy(resolve, attribute, signed_header_admin(key_file) if admin else None)

def legacy_owner_id() -> str:
    """
    The user the data of before the databases had owners belongs to, for the migration that stamps it: the environment
    variable HSDB_LEGACY_OWNER_ID, otherwise the `legacy_owner` of homepie's users.json (the only user at the time the ids were
    introduced). Raises if there is none, so that no data is ever tagged with a guess.
    """
    owner = os.environ.get('HSDB_LEGACY_OWNER_ID')
    if owner:
        return owner
    users_file = os.path.join(os.environ.get('HOMEPIE_DATA_PATH', '/var/lib/homepie'), 'users.json')
    try:
        with open(users_file, encoding='utf-8') as handle:
            owner = json.load(handle).get('legacy_owner')
    except (OSError, ValueError):
        owner = None
    if not owner:
        raise RuntimeError(f'There is no owner for the existing data: run "manage-users list" of homepie once (it gives the users '
                           f'their ids, {users_file}), or set HSDB_LEGACY_OWNER_ID to the id of the user who owns everything')
    return owner
