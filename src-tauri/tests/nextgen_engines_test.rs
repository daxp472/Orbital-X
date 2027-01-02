#![allow(dead_code, unused_imports)]

#[path = "../src/portable.rs"]
mod portable;

mod commands {
    pub mod system {
        pub fn orbital_core_dir() -> std::path::PathBuf {
            std::env::temp_dir().join("orbital_test_core")
        }
    }
}

#[path = "../src/context_cache.rs"]
mod context_cache;

mod engines {
    #[path = "../../src/engines/index_engine.rs"]
    pub mod index_engine;

    #[path = "../../src/engines/spec_tree_engine.rs"]
    pub mod spec_tree_engine;

    #[path = "../../src/engines/memory_graph_engine.rs"]
    pub mod memory_graph_engine;

    #[path = "../../src/engines/orchestrator_engine.rs"]
    pub mod orchestrator_engine;

    #[path = "../../src/engines/speculative_engine.rs"]
    pub mod speculative_engine;
}

#[cfg(test)]
mod tests {
    use super::context_cache::RamContextStore;
    use super::engines::index_engine::WorkspaceIndexEngine;
    use super::engines::memory_graph_engine::{MemoryClass, MemoryGraphEngine};
    use super::engines::orchestrator_engine::{OrchestratorEngine, OrchestratorPhase};
    use super::engines::spec_tree_engine::{SpecTreeEngine, TaskNodeStatus};
    use super::engines::speculative_engine::{prefetch_speculative_context, select_dual_model_pairing};
    use std::fs;
    use std::path::PathBuf;

    struct TempEnv {
        repo: PathBuf,
        state: PathBuf,
    }

    impl TempEnv {
        fn new(tag: &str) -> Self {
            let base = std::env::temp_dir().join(format!(
                "orbital_nextgen_{}_{}",
                tag,
                uuid::Uuid::new_v4().simple()
            ));
            let repo = base.join("repo");
            let state = base.join("workspace_state");
            fs::create_dir_all(&repo).unwrap();
            fs::create_dir_all(&state).unwrap();
            Self { repo, state }
        }
    }

    impl Drop for TempEnv {
        fn drop(&mut self) {
            if let Some(parent) = self.repo.parent() {
                let _ = fs::remove_dir_all(parent);
            }
        }
    }

    #[test]
    fn spec_tree_cross_session_persistence_and_dag_orchestrator_ordering() {
        let env = TempEnv::new("spectree");
        fs::create_dir_all(env.repo.join("db")).unwrap();
        fs::create_dir_all(env.repo.join("backend/routes")).unwrap();
        fs::create_dir_all(env.repo.join("frontend")).unwrap();
        fs::create_dir_all(env.repo.join("tests")).unwrap();

        fs::write(env.repo.join("db/schema.sql"), "CREATE TABLE patients (id TEXT PRIMARY KEY);\n").unwrap();
        fs::write(
            env.repo.join("backend/routes/patients.js"),
            "export function listPatients() { return []; }\n",
        )
        .unwrap();
        fs::write(
            env.repo.join("frontend/PatientsPage.jsx"),
            "import { listPatients } from '../backend/routes/patients';\nexport function PatientsPage() { return listPatients(); }\n",
        )
        .unwrap();
        fs::write(
            env.repo.join("tests/patients.test.js"),
            "test('ok', () => {});\n",
        )
        .unwrap();

        let idx = WorkspaceIndexEngine::new(env.repo.clone());
        idx.rebuild_index_sync();

        let mut engine = SpecTreeEngine::new(env.repo.clone(), env.state.clone());
        engine.add_invariant("Strict tenant isolation on patient queries").unwrap();
        let tree = engine.scan_and_sync_modules(Some(&idx)).unwrap();
        assert!(tree.modules.len() >= 3);

        let dag = engine
            .decompose_goal_into_dag(
                "Build patient chart endpoint and UI",
                &[
                    "db/schema.sql".into(),
                    "backend/routes/patients.js".into(),
                    "frontend/PatientsPage.jsx".into(),
                    "tests/patients.test.js".into(),
                ],
                None,
            )
            .unwrap();
        assert_eq!(dag.nodes.len(), 4);
        assert_eq!(dag.nodes[0].id, "dag_db");
        assert_eq!(dag.nodes[1].id, "dag_backend");
        assert_eq!(dag.nodes[2].id, "dag_frontend");
        assert_eq!(dag.nodes[3].id, "dag_tests");

        // Attempting to start frontend before backend completes MUST fail dependency check
        let blocked = engine.update_task_status("dag_frontend", TaskNodeStatus::InProgress, None, None);
        assert!(blocked.is_err());

        // Drive OrchestratorEngine sequentially across dependency tiers
        let mut orch = OrchestratorEngine::new();
        orch.begin_planning("Build patient chart endpoint and UI");

        let n1 = orch.start_next_ready_node(&mut engine).unwrap().unwrap();
        assert_eq!(n1.id, "dag_db");
        orch.enter_verification(&mut engine, "dag_db").unwrap();
        let snap1 = orch
            .record_verification_outcome(&mut engine, "dag_db", 0, Some("schema valid".into()), true, Some("h1".into()))
            .unwrap();
        assert_eq!(snap1.phase, OrchestratorPhase::ExecutingReadyNodes);
        assert_eq!(snap1.completed_count, 1);

        // Next ready node must now be dag_backend
        let n2 = orch.start_next_ready_node(&mut engine).unwrap().unwrap();
        assert_eq!(n2.id, "dag_backend");
        let heal_snap = orch
            .record_verification_outcome(&mut engine, "dag_backend", 2, Some("2 type errors".into()), false, None)
            .unwrap();
        assert_eq!(heal_snap.phase, OrchestratorPhase::HealingFailures);
        assert_eq!(heal_snap.heal_attempts, 1);

        // Simulate restart: reload SpecTreeEngine fresh from disk and confirm zero amnesia
        let reloaded = SpecTreeEngine::new(env.repo.clone(), env.state.clone());
        let summary = reloaded.render_compact_prompt_summary();
        assert!(summary.contains("Strict tenant isolation"));
        assert!(summary.contains("dag_db") || summary.contains("Schema & Persistence"));
        assert_eq!(
            reloaded.snapshot().active_dag.unwrap().nodes[0].status,
            TaskNodeStatus::Completed
        );
    }

    #[test]
    fn memory_graph_auto_learns_from_reject_and_recalls_under_5ms() {
        let env = TempEnv::new("memory");
        let mut mem = MemoryGraphEngine::new(env.repo.clone(), env.state.clone());

        mem.upsert_memory(
            MemoryClass::ArchitecturalFact,
            "Backend Framework",
            "Uses Express + Zod validation in backend/controllers (API key sk-testsecret1234567890abcd must stay redacted).",
            vec!["backend/controllers/auth.js".into()],
            vec!["loginHandler".into()],
            5,
            true,
        )
        .unwrap();

        mem.upsert_memory(
            MemoryClass::VerifiedCommand,
            "Test Runner",
            "npx vitest run tests/auth.test.js",
            vec!["tests/auth.test.js".into()],
            vec![],
            4,
            false,
        )
        .unwrap();

        let correction = mem
            .record_user_rejection_feedback(
                "backend/controllers/auth.js",
                "rejected",
                "const db = rawSql('SELECT * FROM users');\nreturn db;",
                Some("const users = await prisma.user.findMany({ where: { tenantId } });\nreturn users;"),
            )
            .unwrap();
        assert_eq!(correction.class, MemoryClass::EpisodicCorrection);
        assert!(correction.content.contains("prisma.user.findMany"));

        mem.update_file_edges(
            "backend/controllers/auth.js",
            &["../services/tokenService.js".into()],
            &["issueJwtToken".into()],
        )
        .unwrap();

        // Reload fresh from disk to prove persistence + secret redaction + <5ms BM25 recall
        let mut reloaded = MemoryGraphEngine::new(env.repo.clone(), env.state.clone());
        let list = reloaded.list_entries();
        assert!(list.iter().any(|e| e.content.contains("[REDACTED_SECRET]")));
        assert!(!list.iter().any(|e| e.content.contains("sk-testsecret1234567890abcd")));

        let res = reloaded.query_hybrid(
            "prisma auth validation backend",
            Some("backend/controllers/auth.js"),
            5,
        );
        assert!(res.elapsed_ms < 5.0, "Hybrid recall exceeded 5ms budget: {}ms", res.elapsed_ms);
        assert!(!res.hits.is_empty());
        assert!(!res.related_edges.is_empty());
    }

    #[test]
    fn speculative_dual_model_pairing_and_ram_prefetch() {
        let env = TempEnv::new("speculative");
        fs::create_dir_all(env.repo.join("src")).unwrap();
        fs::write(
            env.repo.join("src/auth.js"),
            "export function verifyToken(t) {\n  return Boolean(t);\n}\n",
        )
        .unwrap();

        let pairing = select_dual_model_pairing(
            &[
                "qwen2.5-coder:1.5b".into(),
                "llama3.2:3b".into(),
                "qwen3:latest".into(),
                "qwen2.5-coder:14b".into(),
            ],
            Some("qwen3:latest"),
        );
        assert!(pairing.dual_mode_active);
        assert_eq!(pairing.fast_worker_model, "qwen2.5-coder:1.5b");
        assert_eq!(pairing.primary_coder_model, "qwen3:latest");

        let single = select_dual_model_pairing(&["qwen3:latest".into()], None);
        assert!(!single.dual_mode_active);
        assert_eq!(single.primary_coder_model, "qwen3:latest");

        let idx = WorkspaceIndexEngine::new(env.repo.clone());
        let mut ram = RamContextStore::new(true, 1);
        let report = prefetch_speculative_context(
            &env.repo,
            &["src/auth.js".into()],
            Some(&idx),
            &mut ram,
            "active",
        );
        assert_eq!(report.chunks_stored, 1);
        assert!(report.elapsed_ms < 250.0, "Prefetch took {}ms", report.elapsed_ms);
        let recalled = ram.recall("auth.js", Some("active"), 2);
        assert!(!recalled.is_empty());
    }
}
