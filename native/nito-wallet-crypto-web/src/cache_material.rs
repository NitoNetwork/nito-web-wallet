//! Worker-only input to the local sync KDF. Never expose a spending key or
//! root seed through the wallet command protocol or the JSON response ABI.
use super::*;
use orchard_keys::hmac_sha256;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HdSecret {
    mnemonic: SensitiveString,
    bip39_passphrase: SensitiveString,
}

fn derive(single: bool, input: &str) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if single {
        let mut key = parse_private_key(input)?;
        let scalar = Zeroizing::new(key.secret_key.secret_bytes());
        key.secret_key.non_secure_erase();
        return Ok(hmac_sha256(
            scalar.as_ref(),
            if key.compressed {
                b"Nito Web Wallet/sync/v1/single/compressed"
            } else {
                b"Nito Web Wallet/sync/v1/single/uncompressed"
            },
        ));
    }
    let hd: HdSecret = parse_json(input)?;
    let parsed = Mnemonic::parse_in_normalized(Language::English, &hd.mnemonic)
        .map_err(|_| CryptoError::InvalidMnemonic)?;
    let seed = Zeroizing::new(parsed.to_seed(&*hd.bip39_passphrase));
    Ok(hmac_sha256(seed.as_ref(), b"Nito Web Wallet/sync/v1/hd"))
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
/// # Safety
/// Caller owns a writable allocation of length bytes, wiped after the call.
pub unsafe extern "C" fn nito_cache_material(single: u32, data: *mut u8, length: usize) -> u32 {
    if single > 1 || data.is_null() || !(32..=MAX_WASM_BUFFER_BYTES).contains(&length) {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts_mut(data, length) };
    let Ok(input) = std::str::from_utf8(bytes) else {
        return 0;
    };
    let Ok(material) = derive(single == 1, input) else {
        return 0;
    };
    bytes[..32].copy_from_slice(material.as_ref());
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn binds_to_the_actual_wallet_and_uses_bip39_normalization() {
        let words = Mnemonic::from_entropy(&[34; 16]).unwrap().to_string();
        let hd = |pass: &str| {
            derive(
                false,
                &json!({"mnemonic": words, "bip39Passphrase": pass}).to_string(),
            )
            .unwrap()
        };
        assert_eq!(hd("café"), hd("cafe\u{301}"));
        assert_ne!(hd(""), hd(" "));
        let key = PrivateKey::new(SecretKey::from_slice(&[42; 32]).unwrap(), NetworkKind::Main);
        let hex = derive(true, &hex::encode([42; 32])).unwrap();
        assert_eq!(hex, derive(true, &key.to_wif()).unwrap());
        assert_ne!(
            hex,
            derive(
                true,
                &PrivateKey::new_uncompressed(key.inner, NetworkKind::Main).to_wif()
            )
            .unwrap()
        );
        assert_ne!(*hex, [42; 32]);
        assert_ne!(hex, hd(""));
        assert!(derive(true, "").is_err());
    }
}
