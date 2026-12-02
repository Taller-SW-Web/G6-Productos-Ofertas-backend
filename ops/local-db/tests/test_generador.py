import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

KIT = Path(__file__).resolve().parents[1]
BACKEND = KIT.parents[1]
SPEC = importlib.util.spec_from_file_location(
    "generar_sql_local", KIT / "herramientas" / "generar_sql_local.py"
)
GENERATOR = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = GENERATOR
SPEC.loader.exec_module(GENERATOR)


class GeneratorTests(unittest.TestCase):
    def test_migration_sources_cover_eight_schemas_without_duplicate_paths(self):
        schemas = {step[1] for step in GENERATOR.STEPS}
        paths = [(step[0], step[2]) for step in GENERATOR.STEPS]
        self.assertEqual(
            schemas,
            {"taxonomy", "catalog", "pricing", "price_audit", "promotions", "combos", "inventory", "bulk"},
        )
        self.assertEqual(len(paths), 44)
        self.assertEqual(len(paths), len(set(paths)))

    def test_transactional_migration_allowlist_is_explicit(self):
        self_transactional = {step[2] for step in GENERATOR.STEPS if step[3]}
        self.assertEqual(
            self_transactional,
            {
                "apps/pricing-svc/migrations/0004_price_import_idempotency.sql",
                "apps/inventory-svc/migrations/20261104_0001_lifecycle_offline_reconciliation.sql",
                "apps/catalog-svc/migrations-candidate/h5/0001_outbox_delivery.sql",
                "apps/catalog-svc/migrations-candidate/h5/0002_taxonomy_reply_transport.sql",
                "apps/catalog-svc/migrations-candidate/h5/0003_bulk_retry_receipts.sql",
                "apps/inventory-svc/migrations-candidate/h5/0002_allow_bulk_r10_delivery.sql",
                "apps/bulk-svc/migrations/0008_h5_outbox_delivery.sql",
                "apps/bulk-svc/migrations/0009_h5_outbox_delivery_all_destinations.sql",
            },
        )

    def test_backend_migration_inputs_match_committed_head(self):
        for repository, _, path, _ in GENERATOR.STEPS:
            if repository == "backend":
                self.assertEqual(
                    GENERATOR.read_sql(BACKEND, path),
                    GENERATOR.committed_sql(BACKEND, path),
                    path,
                )

    def test_manifest_verifier_embeds_each_path_and_checksum(self):
        manifest = [
            {"repo": "docs", "path": "datos/a.sql", "sha256": "a" * 64},
            {"repo": "backend", "path": "apps/b/migrations/0002_b.sql", "sha256": "b" * 64},
        ]
        sql = GENERATOR.manifest_validation_sql(manifest)
        self.assertIn("datos/a.sql", sql)
        self.assertIn("a" * 64, sql)
        self.assertIn("apps/b/migrations/0002_b.sql", sql)
        self.assertIn("b" * 64, sql)
        self.assertIn("<> 2 THEN", sql)
        self.assertIn("MANIFEST_MISMATCH", sql)

    def test_quote_escapes_sql_literals(self):
        self.assertEqual(GENERATOR.quote("owner's local"), "'owner''s local'")

    def test_read_sql_rejects_paths_outside_checkout(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            outside = root.parent / (root.name + "-outside.sql")
            outside.write_text("SELECT 1;", encoding="utf-8")
            try:
                with self.assertRaises(ValueError):
                    GENERATOR.read_sql(root, "../" + outside.name)
            finally:
                outside.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
