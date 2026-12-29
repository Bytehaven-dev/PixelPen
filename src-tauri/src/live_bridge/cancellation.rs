//! A live write belongs to exactly one HTTP connection and one GUI request.
//! A stream ID spans many steps and must never be used to cancel a request.
use std::collections::HashMap;
use std::io;
use std::net::TcpStream;
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(30);
pub(super) const TIMEOUT: &str = "TIMEOUT: GUI timeout. Inspect the tab revision before retrying any write.";
const CANCELLED: &str = "CANCELLED: Live client disconnected before accepting the write.";

struct Client {
    socket: TcpStream,
    deadline: Instant,
}

impl Client {
    fn check(&self) -> Result<(), &'static str> {
        if Instant::now() >= self.deadline {
            return Err(TIMEOUT);
        }
        // The HTTP body is complete. Each connection serves one request, so
        // a healthy peer is waiting for its response with no more input.
        match self.socket.peek(&mut [0]) {
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => Ok(()),
            _ => Err(CANCELLED),
        }
    }
}

#[derive(Default)]
pub(crate) struct WriteClients(Mutex<HashMap<String, Client>>);

impl WriteClients {
    pub(super) fn register(&self, id: &str, socket: &TcpStream, deadline: Instant) -> io::Result<()> {
        let socket = socket.try_clone()?;
        socket.set_nonblocking(true)?;
        let mut clients = super::live_lock(&self.0).map_err(io::Error::other)?;
        clients.insert(id.to_owned(), Client { socket, deadline });
        Ok(())
    }

    pub(super) fn remove(&self, id: &str) {
        if let Ok(mut clients) = super::live_lock(&self.0) {
            clients.remove(id);
        }
    }

    // The final claim and the disconnect check share one lock. Once claimed,
    // the editor synchronously checks ownership and accepts the step, then
    // may take more time to flush an already committed project or draft.
    pub(super) fn check(&self, id: &str, commit: bool) -> Result<(), &'static str> {
        let mut clients = super::live_lock(&self.0)?;
        clients.get(id).ok_or(CANCELLED)?.check()?;
        if commit {
            clients.remove(id);
        }
        Ok(())
    }

    pub(super) fn wait<T>(&self, id: &str, rx: &mpsc::Receiver<T>, timeout: Duration) -> Result<T, &'static str> {
        let end = Instant::now() + timeout;
        loop {
            // The editor or a withdrawal may have published the terminal
            // result while this worker was descheduled at the deadline.
            if let Ok(value) = rx.try_recv() {
                return Ok(value);
            }
            let remaining = end.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(TIMEOUT);
            }
            let interval = {
                let mut clients = super::live_lock(&self.0)?;
                if let Some(client) = clients.get(id) {
                    if let Err(reason) = client.check() {
                        clients.remove(id);
                        return Err(reason);
                    }
                    remaining.min(POLL)
                } else {
                    remaining
                }
            };
            match rx.recv_timeout(interval) {
                Ok(value) => return Ok(value),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}
