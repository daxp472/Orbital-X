pub mod client;
pub mod manager;
pub mod ridx;
pub mod types;

pub use manager::LspManager;

#[cfg(test)]
mod tests {
    use super::client::{encode_lsp_message, try_decode_lsp_frame};
    use super::types::{detect_workspace_markers, file_uri_to_path, path_to_file_uri, LspLanguage};
    use std::path::Path;

    #[test]
    fn test_lsp_content_length_framing_roundtrip() {
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let mut encoded = encode_lsp_message(body);
        assert!(String::from_utf8_lossy(&encoded).starts_with("Content-Length: "));

        // Partial buffer should return Ok(None)
        let mut partial = encoded[..12].to_vec();
        assert!(try_decode_lsp_frame(&mut partial).unwrap().is_none());

        let decoded = try_decode_lsp_frame(&mut encoded).unwrap().unwrap();
        assert_eq!(decoded["id"], 1);
        assert_eq!(decoded["method"], "initialize");
        assert!(encoded.is_empty());
    }

    #[test]
    fn test_detect_workspace_language_markers() {
        let tmp = std::env::temp_dir().join(format!("orbital_lsp_markers_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        std::fs::write(tmp.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        std::fs::write(tmp.join("tsconfig.json"), "{}").unwrap();
        std::fs::write(tmp.join("pyproject.toml"), "[project]\nname=\"x\"\n").unwrap();
        std::fs::write(tmp.join("go.mod"), "module example.com/x\n").unwrap();

        let detected = detect_workspace_markers(&tmp);
        assert!(detected.contains(&LspLanguage::Rust));
        assert!(detected.contains(&LspLanguage::TypeScript));
        assert!(detected.contains(&LspLanguage::Python));
        assert!(detected.contains(&LspLanguage::Go));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_windows_file_uri_conversion() {
        let uri = path_to_file_uri(Path::new("D:/1work/YT/Orbital X/src/main.rs"));
        assert!(uri.starts_with("file:///"));
        let back = file_uri_to_path(&uri);
        assert!(back.contains("main.rs"));
    }
}
