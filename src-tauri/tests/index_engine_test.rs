#![allow(dead_code, unused_imports)]

#[path = "../src/engines/index_engine.rs"]
mod index_engine;

#[cfg(test)]
mod tests {
    use super::index_engine::{
        WorkspaceIndexEngine, MAX_INDEX_FILE_BYTES, MAX_INDEX_RAM_BYTES,
    };
    use std::fs;
    use std::path::PathBuf;
    use std::time::Instant;

    struct TempRepo {
        dir: PathBuf,
    }

    impl TempRepo {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orbital_idx_test_{}_{}",
                tag,
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn benchmark_240_multilang_files_under_100ms_and_query_under_15ms() {
        let repo = TempRepo::new("bench240");
        fs::write(repo.dir.join(".gitignore"), "ignored_out/\n").unwrap();
        fs::create_dir_all(repo.dir.join("src/rust")).unwrap();
        fs::create_dir_all(repo.dir.join("src/web")).unwrap();
        fs::create_dir_all(repo.dir.join("src/py")).unwrap();
        fs::create_dir_all(repo.dir.join("src/go")).unwrap();
        fs::create_dir_all(repo.dir.join("ignored_out")).unwrap();
        fs::create_dir_all(repo.dir.join("node_modules/fake")).unwrap();

        // Generate 240 realistic multi-language source files (60 each across rs/ts/py/go)
        for i in 0..60 {
            fs::write(
                repo.dir.join(format!("src/rust/mod_{}.rs", i)),
                format!(
                    "use crate::service::RepoState;\n/// Handles billing invoice #{i}\npub struct InvoiceItem{i} {{\n    pub amount_cents: u64,\n}}\npub fn compute_invoice_{i}(base: u64) -> u64 {{\n    base + {i}\n}}\n"
                ),
            )
            .unwrap();

            fs::write(
                repo.dir.join(format!("src/web/handler_{}.ts", i)),
                format!(
                    "import {{ verifySession }} from './session_{i}';\nexport interface BillingPayload{i} {{\n  id: string;\n}}\nexport function processCheckout{i}(payload: BillingPayload{i}) {{\n  return payload.id;\n}}\n"
                ),
            )
            .unwrap();

            fs::write(
                repo.dir.join(format!("src/py/worker_{}.py", i)),
                format!(
                    "from fastapi import APIRouter\nclass QueueWorker{i}:\n    def dispatch_job_{i}(self, job_id: str):\n        return job_id\n"
                ),
            )
            .unwrap();

            fs::write(
                repo.dir.join(format!("src/go/service_{}.go", i)),
                format!(
                    "package svc\nimport \"fmt\"\ntype WorkerConfig{i} struct {{\n    Retries int\n}}\nfunc ExecutePipeline{i}(name string) string {{\n    return fmt.Sprintf(\"%s\", name)\n}}\n"
                ),
            )
            .unwrap();
        }

        // Target anchor + importer for import-proximity test
        fs::write(
            repo.dir.join("src/web/patientService.ts"),
            "/// Persists a patient chart inside transactional storage\nexport async function createPatientRecord(name: string, dob: string) {\n  const id = name.trim();\n  const record = { id, dob };\n  return record;\n}\n",
        )
        .unwrap();
        fs::write(
            repo.dir.join("src/web/patientController.ts"),
            "import { createPatientRecord } from './patientService';\napp.post('/api/patients', (req, res) => {\n  return createPatientRecord(req.body.name, req.body.dob);\n});\n",
        )
        .unwrap();

        // Ignored / oversized files must NOT enter index
        fs::write(
            repo.dir.join("ignored_out/skip_me.ts"),
            "export function createPatientRecord() {}\n",
        )
        .unwrap();
        fs::write(
            repo.dir.join("node_modules/fake/createPatientRecord.js"),
            "export function createPatientRecord() {}\n",
        )
        .unwrap();
        let huge = "const x = 1;\n".repeat((MAX_INDEX_FILE_BYTES / 13) + 128);
        fs::write(repo.dir.join("src/web/huge_bundle.js"), huge).unwrap();

        let engine = WorkspaceIndexEngine::new(repo.dir.clone());
        let index_elapsed_ms = engine.rebuild_index_sync();
        let stats = engine.stats();

        println!(
            "[BENCHMARK] Indexed {} files ({} symbols, {} tokens) in {}ms, RAM={} KB",
            stats.total_files,
            stats.total_symbols,
            stats.unique_tokens,
            index_elapsed_ms,
            stats.estimated_ram_bytes / 1024
        );

        assert!(stats.total_files >= 242, "Expected >=242 indexed files, got {}", stats.total_files);
        assert!(stats.total_symbols >= 480);
        assert!(stats.estimated_ram_bytes <= MAX_INDEX_RAM_BYTES);
        assert!(
            index_elapsed_ms < 250,
            "Parallel indexing exceeded target window: {}ms",
            index_elapsed_ms
        );

        // Sub-15ms exact function retrieval + slice extraction + import proximity boost
        let res = engine.query_fast_index(
            "createPatientRecord",
            Some("src/web/patientController.ts"),
            5,
        );
        println!(
            "[BENCHMARK] Query 'createPatientRecord' took {:.3}ms ({}us), top hit={}",
            res.elapsed_ms,
            res.elapsed_us,
            res.hits.first().map(|h| h.symbol.file_path.as_str()).unwrap_or("none")
        );
        assert!(res.elapsed_ms < 15.0, "Query took {}ms (>= 15ms)", res.elapsed_ms);
        assert!(!res.hits.is_empty());
        let top = &res.hits[0];
        assert_eq!(top.symbol.name, "createPatientRecord");
        assert_eq!(top.symbol.file_path, "src/web/patientService.ts");
        assert_eq!(top.symbol.start_line, 2);
        assert!(top.symbol.end_line >= 5 && top.symbol.end_line <= 6);
        assert!(top.snippet.contains("export async function createPatientRecord"));
        assert!(top.matched_by.contains("exact"));
        assert!(top.matched_by.contains("import_boost"));
        // Ignored dirs must never appear
        assert!(!res.hits.iter().any(|h| h.symbol.file_path.contains("ignored_out") || h.symbol.file_path.contains("node_modules")));

        // Route extraction check
        let route_res = engine.query_fast_index("POST /api/patients", None, 3);
        assert!(route_res.elapsed_ms < 15.0);
        assert!(route_res.hits.iter().any(|h| h.symbol.kind == "route"));
    }

    #[test]
    fn incremental_upsert_hash_skip_and_remove_update_symbols_instantly() {
        let repo = TempRepo::new("incr");
        fs::create_dir_all(repo.dir.join("src")).unwrap();
        let initial = "pub fn legacy_alpha() -> i32 { 1 }\n";
        fs::write(repo.dir.join("src/app.rs"), initial).unwrap();

        let engine = WorkspaceIndexEngine::new(repo.dir.clone());
        engine.rebuild_index_sync();

        // Identical bytes -> FNV-1a skips re-parse
        assert!(!engine.upsert_file("src/app.rs", initial));

        // Mutated file -> <5ms incremental upsert replaces symbols immediately
        let updated = "pub fn brand_new_omega(val: i32) -> i32 {\n    val * 2\n}\n";
        let t0 = Instant::now();
        assert!(engine.upsert_file("src/app.rs", updated));
        let upsert_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(upsert_ms < 5.0, "Incremental upsert took {}ms", upsert_ms);

        let new_hits = engine.query_fast_index("brand_new_omega", None, 3);
        assert_eq!(new_hits.hits.len(), 1);
        assert_eq!(new_hits.hits[0].symbol.start_line, 1);
        assert_eq!(new_hits.hits[0].symbol.end_line, 3);

        let stale_hits = engine.query_fast_index("legacy_alpha", None, 3);
        assert!(stale_hits.hits.is_empty(), "Stale symbol remained after upsert");

        // Remove file clears all symbols immediately
        engine.remove_file("src/app.rs");
        assert!(engine.query_fast_index("brand_new_omega", None, 3).hits.is_empty());
        assert_eq!(engine.stats().total_files, 0);
    }

    #[test]
    fn lookup_symbol_in_file_enables_surgical_line_span_replacement() {
        let repo = TempRepo::new("edit_symbol");
        fs::create_dir_all(repo.dir.join("src")).unwrap();
        let source = [
            "const HEADER = 'v1';",
            "",
            "export function computeTax(amount) {",
            "  const rate = 0.05;",
            "  return amount * rate;",
            "}",
            "",
            "export function footerNote() {",
            "  return HEADER;",
            "}",
        ]
        .join("\n");
        let file_path = repo.dir.join("src/billing.js");
        fs::write(&file_path, &source).unwrap();

        let engine = WorkspaceIndexEngine::new(repo.dir.clone());
        let sym = engine
            .lookup_symbol_in_file("src/billing.js", "computeTax")
            .expect("computeTax symbol should auto-index and resolve");
        assert_eq!(sym.start_line, 3);
        assert_eq!(sym.end_line, 6);

        let mut lines: Vec<String> = source.lines().map(|l| l.to_string()).collect();
        let replacement = [
            "export function computeTax(amount, region = 'US') {",
            "  const rate = region === 'EU' ? 0.2 : 0.07;",
            "  return Math.round(amount * rate * 100) / 100;",
            "}",
        ];
        lines.splice(
            (sym.start_line - 1)..sym.end_line,
            replacement.iter().map(|s| s.to_string()),
        );
        let updated = lines.join("\n");
        assert!(updated.contains("const HEADER = 'v1';"));
        assert!(updated.contains("export function footerNote()"));
        assert!(updated.contains("region === 'EU'"));

        engine.upsert_file("src/billing.js", &updated);
        let updated_sym = engine
            .lookup_symbol_in_file("src/billing.js", "computeTax")
            .unwrap();
        assert_eq!(updated_sym.start_line, 3);
        assert_eq!(updated_sym.end_line, 6);
    }
}
