#![allow(dead_code, unused_imports)]

#[path = "../src/portable.rs"]
mod portable;
#[path = "../src/boilerplate/mod.rs"]
mod boilerplate;
#[path = "../src/workspace.rs"]
mod workspace;
#[path = "../src/policy.rs"]
mod policy;
#[path = "../src/isolation/mod.rs"]
mod isolation;
#[path = "../src/terminal.rs"]
mod terminal;

#[cfg(test)]
mod tests {
    use super::isolation::IsolationEngine;
    use super::terminal::{AgentTerminalRegistry, InteractiveTerminalManager};
    use std::fs;
    use std::path::PathBuf;

    struct TempWs {
        dir: PathBuf,
    }

    impl TempWs {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orbital_term_it_{}_{}",
                tag,
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }
    }

    impl Drop for TempWs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn integration_3_slot_ai_terminal_registry_cap_and_kill() {
        let reg = AgentTerminalRegistry::new();
        assert_eq!(reg.allocate_and_start(Some(1), "c1", "npm test", "Test", 45).unwrap(), 1);
        assert_eq!(reg.allocate_and_start(Some(2), "c2", "npm run lint", "Lint", 45).unwrap(), 2);
        assert_eq!(reg.allocate_and_start(Some(3), "c3", "cargo check", "Build", 45).unwrap(), 3);

        // 4th concurrent AI slot must fail with explicit cap message
        let err = reg.allocate_and_start(None, "c4", "echo overflow", "Extra", 30).unwrap_err();
        assert!(err.contains("3 AI terminal slots"));

        reg.append_output(2, "Lint line 1\nLint line 2\n");
        let killed = reg.mark_killed(2).unwrap();
        assert_eq!(killed.status, "killed");
        assert!(!killed.active);
        assert!(killed.output_tail.contains("Lint line 2"));

        // Slot 2 is now free for reuse
        assert_eq!(reg.allocate_and_start(None, "c4", "echo reused", "Reuse", 30).unwrap(), 2);
    }

    #[tokio::test]
    async fn integration_interactive_shell_exec_poll_and_close() {
        let ws = TempWs::new("pty_shell");
        let mgr = InteractiveTerminalManager::new();
        let info = mgr
            .create_session(Some("it_sess_1".into()), Some("TestShell".into()), Some(ws.dir.to_string_lossy().to_string()), None)
            .await
            .unwrap();
        assert!(info.is_alive);

        mgr.write_input("it_sess_1", "echo ORBITAL_SHELL_OK\n")
            .await
            .unwrap();

        let mut collected = String::new();
        for _ in 0..25 {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            let chunk = mgr.poll_output("it_sess_1").await.unwrap();
            collected.push_str(&chunk);
            if collected.contains("ORBITAL_SHELL_OK") {
                break;
            }
        }
        assert!(collected.contains("ORBITAL_SHELL_OK"), "Captured output: {}", collected);

        mgr.close_session("it_sess_1").await.unwrap();
        assert!(mgr.list_sessions().await.is_empty());
    }

    #[tokio::test]
    async fn integration_timeout_preserves_streamed_stdout() {
        let ws = TempWs::new("timeout_capture");
        let engine = IsolationEngine::new(ws.dir.clone()).unwrap();
        #[cfg(target_os = "windows")]
        let cmd = "Write-Output 'BEFORE_TIMEOUT_LINE'; Start-Sleep -Seconds 5";
        #[cfg(not(target_os = "windows"))]
        let cmd = "echo BEFORE_TIMEOUT_LINE; sleep 5";

        let res = engine
            .execute_sandboxed_command_streaming(cmd, Some(&ws.dir), 1, None, None)
            .await
            .unwrap();
        assert!(res.timed_out);
        assert!(res.stdout.contains("BEFORE_TIMEOUT_LINE"), "stdout lost on timeout: {:?}", res);
        assert!(res.stderr.contains("TIMER ENDED"));
    }
}
