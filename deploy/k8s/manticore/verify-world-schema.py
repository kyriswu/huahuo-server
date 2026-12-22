#!/usr/bin/env python3
"""Validate raw, headerless SHOW CREATE TABLE output from Manticore 32.1.3."""

import re
import sys
from pathlib import Path

DDL = Path(__file__).resolve().parents[3] / "infra/manticore/external-world-v1.sql"


def schema(sql: str, *, expected: bool) -> dict:
    tables = {}
    for statement in sql.strip().rstrip(";").split(";"):
        match = re.fullmatch(
            r"CREATE TABLE (?:IF NOT EXISTS )?(world_\w+) \(([^)]+)\)\s+(.+)",
            " ".join(statement.split()),
        )
        if not match:
            sys.exit("Unexpected world schema output")
        table, fields, options = match.groups()
        if table in tables:
            sys.exit(f"Repeated table {table}")
        # SHOW CREATE reorders attributes after text fields and adds the implicit ID.
        columns = ["id bigint"] if expected else []
        for column in fields.split(","):
            name, kind = column.strip().split(" ", 1)
            kind = {"int": "integer", "string attribute": "string"}.get(kind, kind)
            columns.append(f"{name} {kind}")
        options = re.sub(r"rt_mem_limit='(\d+)M'", lambda m: f"rt_mem_limit='{int(m[1]) * 1048576}'", options)
        tables[table] = (sorted(columns), sorted(options.split()))
    return tables


wanted = schema(DDL.read_text(), expected=True)
# The deployment client (admin-sql.sh) prefixes each raw CREATE with its table name.
actual = schema(re.sub(r"(?m)^world_\w+\t(?=CREATE TABLE )", ";", sys.stdin.read()).lstrip(";"), expected=False)
for key in sorted(actual.keys() | wanted.keys()):
    if key not in actual or actual[key] != wanted.get(key):
        sys.exit(f"World schema mismatch for {key}")
print("Verified external-world-v1 columns, storage modes and table options.")
