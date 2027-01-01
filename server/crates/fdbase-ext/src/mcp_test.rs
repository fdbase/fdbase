use std::collections::HashMap;

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;

#[tokio::test]
async fn http_rpc_rejects_oversized_response_body_above_4mib_cap()
-> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut req_buf = [0u8; 2048];
            let _ = socket.read(&mut req_buf).await;
            let oversized_len = MAX_MCP_HTTP_RESPONSE_BYTES + 1024;
            let header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = socket.write_all(header.as_bytes()).await;
            let chunk_data = vec![b'a'; 64 * 1024];
            let chunk_hdr = format!("{:x}\r\n", chunk_data.len());
            let mut sent = 0usize;
            while sent < oversized_len {
                if socket.write_all(chunk_hdr.as_bytes()).await.is_err()
                    || socket.write_all(&chunk_data).await.is_err()
                    || socket.write_all(b"\r\n").await.is_err()
                {
                    break;
                }
                sent += chunk_data.len();
            }
            let _ = socket.write_all(b"0\r\n\r\n").await;
        }
    });

    let url = format!("http://{addr}/mcp");
    let Err(err) = call_http_rpc(&url, true, &HashMap::new(), "tools/call", json!({})).await else {
        server.abort();
        return Err("oversized MCP HTTP response must be rejected".into());
    };
    assert!(
        err.to_string().contains("exceeds") && err.to_string().contains("bytes"),
        "unexpected error: {err}"
    );
    server.abort();
    Ok(())
}
