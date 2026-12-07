//! Secrets of the web app kept in the OS keychain: Keychain on macOS, Credential Manager on
//! Windows, and the Secret Service on Linux.

use keyring::{Entry, Error};

/// The keychain service every secret is stored under, the app's bundle identifier.
const SERVICE: &str = "dev.toodo.app";

fn entry(key: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, key).map_err(|err| err.to_string())
}

// Async so a slow keychain (or its unlock prompt) never blocks the main thread.

#[tauri::command]
pub async fn secure_store_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command]
pub async fn secure_store_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?
        .set_password(&value)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn secure_store_remove(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}
