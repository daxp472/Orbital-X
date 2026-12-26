#![allow(dead_code, unused_imports)]

#[path = "../src/portable.rs"]
mod portable;
#[path = "../src/boilerplate/mod.rs"]
mod boilerplate;
#[path = "../src/workspace.rs"]
mod workspace;
#[path = "../src/vfs/mod.rs"]
mod vfs;

mod lsp {
    pub struct LspManager;
    impl LspManager {
        pub async fn references(
            &self,
            _raw_path: &str,
            _line: u32,
            _character: u32,
        ) -> Result<serde_json::Value, String> {
            Ok(serde_json::Value::Null)
        }
    }
}

#[path = "../src/engines/refactor_engine.rs"]
mod refactor_engine;

#[cfg(test)]
mod tests {
    use super::refactor_engine::{plan_symbol_rename, preview_or_apply_symbol_rename};
    use super::vfs::checkpoints::{safe_restore_file_on_disk, CheckpointStore};
    use super::vfs::VfsEngine;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    struct TempWorkspace {
        dir: PathBuf,
    }

    impl TempWorkspace {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orbital_refactor_it_{}_{}",
                tag,
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn integration_word_boundary_imports_and_gitignore() {
        let ws = TempWorkspace::new("word_boundary");
        fs::write(ws.dir.join(".gitignore"), "ignored_out/\n*.min.js\n").unwrap();
        fs::create_dir_all(ws.dir.join("src/routes")).unwrap();
        fs::create_dir_all(ws.dir.join("ignored_out")).unwrap();
        fs::create_dir_all(ws.dir.join("node_modules/dep")).unwrap();

        fs::write(
            ws.dir.join("src/patientService.js"),
            "export function getPatient(id) {\n  const getPatientByToken = id;\n  return getPatientByToken;\n}\n",
        )
        .unwrap();
        fs::write(
            ws.dir.join("src/routes/patients.js"),
            "import { getPatient } from '../patientService.js';\n// getPatient in comment\nexport const load = (req) => {\n  const msg = \"getPatient\";\n  return getPatient(req.id);\n};\n",
        )
        .unwrap();
        fs::write(ws.dir.join("ignored_out/bundle.js"), "getPatient(1);\n").unwrap();
        fs::write(ws.dir.join("src/app.min.js"), "getPatient(2);\n").unwrap();
        fs::write(ws.dir.join("node_modules/dep/index.js"), "getPatient(3);\n").unwrap();

        let plan = plan_symbol_rename(
            &ws.dir,
            Some("src/patientService.js"),
            "getPatient",
            "fetchPatientById",
            &[],
            false,
        )
        .unwrap();

        assert_eq!(plan.files_affected, 2);
        assert_eq!(plan.total_occurrences, 3);

        let route_file = plan
            .files
            .iter()
            .find(|f| f.file_path == "src/routes/patients.js")
            .unwrap();
        assert!(route_file.import_updated);
        assert!(route_file
            .new_content
            .contains("import { fetchPatientById } from '../patientService.js';"));
        assert!(route_file
            .new_content
            .contains("return fetchPatientById(req.id);"));
        assert!(route_file.new_content.contains("// getPatient in comment"));
        assert!(route_file.new_content.contains("\"getPatient\""));

        let svc_file = plan
            .files
            .iter()
            .find(|f| f.file_path == "src/patientService.js")
            .unwrap();
        assert!(svc_file
            .new_content
            .contains("export function fetchPatientById(id)"));
        assert!(svc_file
            .new_content
            .contains("const getPatientByToken = id;"));
    }

    #[test]
    fn integration_collision_and_invalid_identifier_rejection() {
        let ws = TempWorkspace::new("collision");
        fs::create_dir_all(ws.dir.join("src")).unwrap();
        fs::write(
            ws.dir.join("src/api.ts"),
            "export function getPatient() {}\nexport const fetchPatient = () => {};\n",
        )
        .unwrap();

        let col_err = plan_symbol_rename(
            &ws.dir,
            Some("src/api.ts"),
            "getPatient",
            "fetchPatient",
            &[],
            false,
        )
        .unwrap_err();
        assert!(col_err.contains("Collision detected"));

        let kw_err = plan_symbol_rename(
            &ws.dir,
            Some("src/api.ts"),
            "getPatient",
            "return",
            &[],
            false,
        )
        .unwrap_err();
        assert!(kw_err.contains("reserved keyword"));
    }

    #[tokio::test]
    async fn integration_vfs_staging_and_reject_all_rollback() {
        let ws = TempWorkspace::new("vfs_rollback");
        fs::create_dir_all(ws.dir.join("src")).unwrap();
        let f1 = ws.dir.join("src/handler.js");
        let f2 = ws.dir.join("src/index.js");
        let orig1 = "export function oldFn() { return 42; }\n";
        let orig2 = "import { oldFn } from './handler.js';\nconsole.log(oldFn());\n";
        fs::write(&f1, orig1).unwrap();
        fs::write(&f2, orig2).unwrap();

        let vfs = VfsEngine::new(ws.dir.clone());
        let ckpts = Arc::new(Mutex::new(CheckpointStore::default()));

        let res = preview_or_apply_symbol_rename(
            &ws.dir,
            Some("src/handler.js"),
            Some(1),
            "oldFn",
            "newFn",
            false,
            None,
            Some(&vfs),
            Some(&ckpts),
        )
        .await
        .unwrap();

        assert!(res.staged_in_vfs);
        assert!(res.checkpoint_id.is_some());
        assert_eq!(res.files_affected, 2);

        // VFS shadow updated; physical disk untouched prior to Accept All
        assert!(vfs
            .read_file(Path::new("src/index.js"))
            .await
            .unwrap()
            .contains("console.log(newFn());"));
        assert_eq!(fs::read_to_string(&f2).unwrap(), orig2);

        // Rollback via Reject All restores baselines cleanly
        let baselines = ckpts.lock().unwrap().take_all_unreviewed_baselines();
        assert_eq!(baselines.len(), 2);
        vfs.rollback_all().await;
        assert_eq!(vfs.dirty_count().await, 0);
        for snap in baselines {
            safe_restore_file_on_disk(&ws.dir, &snap).unwrap();
        }
        assert_eq!(fs::read_to_string(&f1).unwrap(), orig1);
        assert_eq!(fs::read_to_string(&f2).unwrap(), orig2);
    }
}
