//! Per-service secrets. The database contains only a random reference to a credential.
use super::{bad, Result};

pub(super) const AVAILABLE: bool = cfg!(windows);

#[cfg(not(windows))]
pub(super) fn read(_id: &str) -> Result<Option<String>> {
    Ok(None)
}
#[cfg(not(windows))]
pub(super) fn write(_id: &str, _key: &str) -> Result<()> {
    Err(bad("保存 API 密钥需要 Windows 凭据管理器"))
}
#[cfg(not(windows))]
pub(super) fn remove(_id: &str) -> Result<()> {
    Err(bad("请在保存密钥的 Windows 电脑上删除密钥"))
}

#[cfg(windows)]
pub(super) use wincred::{read, remove, write};

#[cfg(windows)]
#[allow(unsafe_code)]
mod wincred {
    use super::*;
    use crate::{Problem, StatusCode};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND, ERROR_NO_SUCH_LOGON_SESSION},
        Security::Credentials::{
            CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
            CRED_MAX_CREDENTIAL_BLOB_SIZE, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        },
    };
    use zeroize::{Zeroize, Zeroizing};

    fn target(id: &str) -> Result<Vec<u16>> {
        if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(bad("密钥标识无效"));
        }
        Ok(format!("MossLab/Chat/{id}\0").encode_utf16().collect())
    }

    fn failure(code: u32, message: &'static str) -> Problem {
        let message = if code == ERROR_NO_SUCH_LOGON_SESSION {
            "当前登录会话无法使用 Windows 凭据管理器，请在本机登录后重试"
        } else {
            message
        };
        Problem(StatusCode::SERVICE_UNAVAILABLE, message)
    }

    pub(crate) fn write(id: &str, key: &str) -> Result<()> {
        if key.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
            return Err(bad("Windows 凭据管理器最多可保存 2560 字节的 API 密钥"));
        }
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(bad("API 密钥格式无效"));
        }
        let mut name = target(id)?;
        // Generic credentials store application-defined bytes, without a terminator.
        let mut blob = Zeroizing::new(key.as_bytes().to_vec());
        let value = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: name.as_mut_ptr(),
            CredentialBlob: blob.as_mut_ptr(),
            CredentialBlobSize: blob.len() as u32,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // SAFETY: the terminated target and bounded blob live through the synchronous call.
        unsafe {
            if CredWriteW(&value, 0) == 0 {
                return Err(failure(
                    GetLastError(),
                    "Windows 凭据管理器未能保存 API 密钥",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn read(id: &str) -> Result<Option<String>> {
        let name = target(id)?;
        let mut raw = std::ptr::null_mut();
        // SAFETY: the target is NUL-terminated and raw is a writable out pointer.
        unsafe {
            if CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) == 0 {
                return match GetLastError() {
                    ERROR_NOT_FOUND => Ok(None),
                    code => Err(failure(code, "无法从 Windows 凭据管理器读取 API 密钥")),
                };
            }
        }
        // SAFETY: CredReadW returns one caller-owned allocation, including the
        // writable blob. Copy only a valid key and scrub the buffer before CredFree.
        let key = unsafe {
            let value = &*raw;
            let size = value.CredentialBlobSize;
            let key = if !value.CredentialBlob.is_null()
                && (1..=CRED_MAX_CREDENTIAL_BLOB_SIZE).contains(&size)
            {
                let bytes = std::slice::from_raw_parts_mut(value.CredentialBlob, size as usize);
                let text = std::str::from_utf8(bytes)
                    .ok()
                    .filter(|s| s.bytes().all(|b| b.is_ascii_graphic()))
                    .map(str::to_owned);
                bytes.zeroize();
                text
            } else {
                None
            };
            CredFree(raw.cast());
            key
        };
        key.map(Some)
            .ok_or_else(|| bad("已保存的 API 密钥无效，请更换密钥"))
    }

    pub(crate) fn remove(id: &str) -> Result<()> {
        let name = target(id)?;
        // SAFETY: the terminated target remains live through CredDeleteW.
        unsafe {
            if CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) == 0 {
                let code = GetLastError();
                if code != ERROR_NOT_FOUND {
                    return Err(failure(code, "Windows 凭据管理器未能删除 API 密钥"));
                }
            }
        }
        Ok(())
    }

    #[test]
    fn credential_round_trip() {
        struct Cleanup(String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = remove(&self.0);
            }
        }
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).unwrap();
        let id = format!("{:032x}", u128::from_le_bytes(bytes));
        assert!(matches!(read(&id), Ok(None)));
        let _cleanup = Cleanup(id.clone());
        assert!(write(&id, "example-key-A").is_ok());
        assert!(matches!(read(&id), Ok(Some(key)) if key == "example-key-A"));
        assert!(write(&id, "example-key-B").is_ok());
        assert!(write(&id, &"x".repeat(2561)).is_err());
        assert!(write(&format!("{id}\0bad"), "invalid-target").is_err());
        assert!(matches!(read(&id), Ok(Some(key)) if key == "example-key-B"));
        assert!(remove(&id).is_ok());
        assert!(matches!(read(&id), Ok(None)));
        assert!(remove(&id).is_ok());
    }
}
