pub mod hid_mapping;
pub mod msgpack;
pub mod websocket_handler;

use crate::error::Result;
use bytes::Bytes;
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct AppMessage {
    pub id: String,
    pub protocol: String,
    pub session_id: u8,
    pub priority: AppMessagePriority,
    pub data: Bytes,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AppMessagePriority {
    #[default]
    Normal,
    Bulk,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct AppSession {
    pub id: u8,
    pub protocol: String,
    pub tx: mpsc::UnboundedSender<AppMessage>,
}

use crate::app::msgpack::MsgPackProtocolHandler;
use crate::app::websocket_handler::WebSocketProtocolHandler;

pub enum AppProtocolHandlerEnum {
    MsgPack(Box<MsgPackProtocolHandler>),
    WebSocket(WebSocketProtocolHandler),
}

impl AppProtocolHandlerEnum {
    pub fn protocol_name(&self) -> &str {
        match self {
            AppProtocolHandlerEnum::MsgPack(handler) => handler.protocol_name(),
            AppProtocolHandlerEnum::WebSocket(handler) => handler.protocol_name(),
        }
    }

    pub async fn handle_message(&mut self, message: AppMessage) -> Result<Option<AppMessage>> {
        match self {
            AppProtocolHandlerEnum::MsgPack(handler) => handler.handle_message(message).await,
            AppProtocolHandlerEnum::WebSocket(handler) => handler.handle_message(message).await,
        }
    }

    pub fn as_msgpack_mut(&mut self) -> Option<&mut MsgPackProtocolHandler> {
        match self {
            AppProtocolHandlerEnum::MsgPack(handler) => Some(handler),
            _ => None,
        }
    }
}

pub fn artist_without_badges(mut artist: &str) -> &str {
    loop {
        match artist
            .strip_prefix("Video Available • ")
            .or_else(|| artist.strip_prefix("Lossless • "))
            .or_else(|| artist.strip_suffix(" • Video Available"))
            .or_else(|| artist.strip_suffix(" • Lossless"))
        {
            Some(rest) if !rest.is_empty() => artist = rest,
            _ => return artist,
        }
    }
}

pub struct AppCommunicationManager {
    sessions: HashMap<u8, AppSession>,
    handlers: HashMap<String, AppProtocolHandlerEnum>,
    to_iap2_tx: mpsc::UnboundedSender<(u8, AppMessagePriority, Bytes)>,
}

impl AppCommunicationManager {
    pub fn new(to_iap2_tx: mpsc::UnboundedSender<(u8, AppMessagePriority, Bytes)>) -> Self {
        Self {
            sessions: HashMap::new(),
            handlers: HashMap::new(),
            to_iap2_tx,
        }
    }

    pub fn register_handler(&mut self, handler: AppProtocolHandlerEnum) {
        let protocol = handler.protocol_name().to_string();
        info!("Registering app protocol handler: {}", protocol);
        self.handlers.insert(protocol, handler);
    }

    pub fn get_handler_mut(&mut self, protocol: &str) -> Option<&mut AppProtocolHandlerEnum> {
        self.handlers.get_mut(protocol)
    }

    pub fn app_ready_flag(&self) -> Option<Arc<AtomicBool>> {
        self.handlers
            .get("com.usenocturne.daemon")
            .and_then(|h| match h {
                AppProtocolHandlerEnum::MsgPack(handler) => Some(handler.app_ready_flag()),
                _ => None,
            })
    }

    pub fn spotify_installed_flag(&self) -> Option<Arc<AtomicBool>> {
        self.handlers
            .get("com.usenocturne.daemon")
            .and_then(|h| match h {
                AppProtocolHandlerEnum::MsgPack(handler) => Some(handler.spotify_installed_flag()),
                _ => None,
            })
    }

    pub fn create_session(&mut self, session_id: u8, protocol: String) -> Result<()> {
        let (tx, mut rx) = mpsc::unbounded_channel();

        let session = AppSession {
            id: session_id,
            protocol: protocol.clone(),
            tx,
        };

        self.sessions.insert(session_id, session);
        info!(
            "Created app session {} for protocol {}",
            session_id, protocol
        );

        let to_iap2_tx = self.to_iap2_tx.clone();
        let protocol_clone = protocol.clone();

        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                debug!(
                    "App session {} received message: {:?}",
                    session_id, message.id
                );

                if let Err(e) = to_iap2_tx.send((session_id, message.priority, message.data)) {
                    warn!("Failed to send message to iAP2: {}", e);
                    break;
                }
            }
            info!("App session {} ({}) task ended", session_id, protocol_clone);
        });

        Ok(())
    }

    pub async fn close_session(&mut self, session_id: u8) {
        let Some(session) = self.sessions.remove(&session_id) else {
            return;
        };
        if let Some(AppProtocolHandlerEnum::MsgPack(handler)) =
            self.handlers.get_mut(&session.protocol)
        {
            handler.clear_session(session_id).await;
        }
    }

    pub async fn handle_incoming_data(&mut self, session_id: u8, data: Bytes) -> Result<()> {
        let session = self.sessions.get(&session_id);
        if session.is_none() {
            warn!("No app session found for ID {}", session_id);
            return Ok(());
        }

        let session = session.unwrap();
        let protocol = &session.protocol;
        let session_tx = session.tx.clone();

        if let Some(handler) = self.handlers.get_mut(protocol) {
            if let Some(mp_handler) = handler.as_msgpack_mut() {
                mp_handler.set_session_info(session_tx, session_id).await;
            }
            let message = AppMessage {
                id: uuid::Uuid::new_v4().to_string(),
                protocol: protocol.clone(),
                session_id,
                priority: AppMessagePriority::Normal,
                data,
            };

            debug!(
                "Processing app message: {} (session {}, protocol {})",
                message.id, session_id, protocol
            );

            if let Some(mut response) = handler.handle_message(message).await? {
                response.session_id = session_id;

                if let Some(session) = self.sessions.get(&session_id) {
                    debug!(
                        "Sending response to app session {}: {}",
                        session_id, response.id
                    );
                    if let Err(e) = session.tx.send(response) {
                        warn!(
                            "Failed to send response to app session {}: {}",
                            session_id, e
                        );
                    }
                }
            }
        } else {
            warn!("No handler registered for protocol {}", protocol);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::ImageCache;
    use crate::http::WebSocketServer;
    use std::sync::atomic::Ordering;
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn closing_current_ea_session_retires_readiness_without_closing_bluetooth() {
        let (app_tx, _app_rx) = mpsc::unbounded_channel();
        let (voice_tx, _voice_rx) = mpsc::unbounded_channel();
        let server = Arc::new(WebSocketServer::new(
            app_tx,
            voice_tx,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        ));
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut manager = AppCommunicationManager::new(tx);
        let mut handler = MsgPackProtocolHandler::new(Some(Arc::clone(&server)));
        handler.set_connection_route("iap2:test".into());
        let protocol = handler.protocol_name().to_owned();
        let ready = handler.app_ready_flag();
        let installed = handler.spotify_installed_flag();
        manager.register_handler(AppProtocolHandlerEnum::MsgPack(Box::new(handler)));
        let event = rmp_serde::to_vec_named(&msgpack::MsgPackMessage::Event {
            topic: "app.ready".into(),
            data: serde_json::json!({
                "platform": "ios", "subscribed": true, "spotify_installed": true
            }),
        })
        .unwrap();

        for id in [7, 8] {
            manager.create_session(id, protocol.clone()).unwrap();
            for chunk in MsgPackProtocolHandler::create_chunks(&event).unwrap() {
                manager.handle_incoming_data(id, chunk).await.unwrap();
            }
            assert!(server.has_voice_session().await);
            assert!(ready.load(Ordering::Acquire));
            assert!(installed.load(Ordering::Relaxed));
        }
        manager.close_session(7).await;
        assert!(server.has_voice_session().await);
        assert!(ready.load(Ordering::Acquire));
        manager.close_session(8).await;
        assert!(!server.has_voice_session().await);
        assert!(!ready.load(Ordering::Acquire));
        assert!(!installed.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn closing_ea_session_releases_forwarder() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut manager = AppCommunicationManager::new(tx);
        let handler = MsgPackProtocolHandler::new(None);
        let protocol = handler.protocol_name().to_owned();
        manager.register_handler(AppProtocolHandlerEnum::MsgPack(Box::new(handler)));
        manager.create_session(7, protocol).unwrap();
        manager.handle_incoming_data(7, Bytes::new()).await.unwrap();
        manager.close_session(7).await;
        drop(manager.to_iap2_tx);
        let forwarded = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv())
            .await
            .expect("forwarder retained the closed session");
        assert!(forwarded.is_none());
    }
}
