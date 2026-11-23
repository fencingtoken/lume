use percent_encoding::percent_decode_str;
use std::borrow::Cow;
use std::path::PathBuf;
use tauri::http::{header, Request, Response, StatusCode};

fn error_response(status: StatusCode, message: &str) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Cow::Owned(message.as_bytes().to_vec()))
        .unwrap()
}

pub fn handle(request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let raw_path = request.uri().path();
    if raw_path.is_empty() || raw_path == "/" {
        return error_response(StatusCode::NOT_FOUND, "not found");
    }
    let decoded = match percent_decode_str(raw_path).decode_utf8() {
        Ok(path) => path.to_string(),
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid path encoding"),
    };
    let path = PathBuf::from(&decoded);
    let path = match path.canonicalize() {
        Ok(path) => path,
        Err(_) => return error_response(StatusCode::NOT_FOUND, "file not found"),
    };
    if !path.is_file() {
        return error_response(StatusCode::NOT_FOUND, "file not found");
    }
    if crate::scope::require(&path).is_err() {
        return error_response(
            StatusCode::FORBIDDEN,
            "file is outside the opened workspaces",
        );
    }

    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let allowed = matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "avif"
            | "bmp"
            | "ico"
            | "svg"
            | "html"
            | "htm"
            | "css"
            | "js"
            | "mjs"
            | "json"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "txt"
            | "md"
            | "map"
    );
    if !allowed {
        return error_response(StatusCode::FORBIDDEN, "unsupported preview asset");
    }

    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "cannot read file"),
    };
    let mime = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .to_string();

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-cache");
    if matches!(ext.as_str(), "html" | "htm") {
        // A previewed HTML file may run its own scripts, but it must not be able to
        // read other local files or phone home with their contents.
        builder = builder.header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'self'",
        );
    }
    builder
        .body(Cow::Owned(bytes))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-protocol-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn request(path: &std::path::Path) -> Request<Vec<u8>> {
        let uri = format!("lume://localhost{}", path.to_string_lossy());
        Request::builder().uri(uri).body(Vec::new()).unwrap()
    }

    #[test]
    fn protocol_serves_workspace_files_and_blocks_outside_paths() {
        let workspace = temp_dir("inside");
        let outside = temp_dir("outside");
        let markdown = workspace.join("README.md");
        let html = workspace.join("preview.html");
        let secret = outside.join("secret.md");
        std::fs::write(&markdown, "# hello").unwrap();
        std::fs::write(&html, "<!doctype html><title>x</title>").unwrap();
        std::fs::write(&secret, "top secret").unwrap();
        crate::scope::register(&workspace);

        let inside = handle(request(&markdown));
        assert_eq!(inside.status(), 200);
        assert!(inside
            .headers()
            .get("access-control-allow-origin")
            .is_none());
        assert_eq!(
            inside.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );

        let html_response = handle(request(&html));
        assert_eq!(html_response.status(), 200);
        let csp = html_response
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("default-src 'none'"));

        let blocked = handle(request(&secret));
        assert_eq!(blocked.status(), 403);

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn protocol_rejects_disallowed_extensions_even_inside_workspace() {
        let workspace = temp_dir("ext");
        let private_key = workspace.join("id_rsa");
        std::fs::write(&private_key, "-----BEGIN").unwrap();
        crate::scope::register(&workspace);

        let response = handle(request(&private_key));
        assert_eq!(response.status(), 403);

        let _ = std::fs::remove_dir_all(&workspace);
    }
}
