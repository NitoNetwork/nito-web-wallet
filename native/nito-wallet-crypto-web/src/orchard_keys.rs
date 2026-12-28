use bitcoin::{
    bip32::DerivationPath,
    hashes::{Hash, HashEngine, Hmac, HmacEngine, sha256},
    secp256k1::Secp256k1,
};
use orchard::keys::{FullViewingKey, Scope, SpendingKey};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{CryptoError, SensitiveString, master_xpriv_with_passphrase, parse_json};

const MAX_DERIVATION_ATTEMPTS: u32 = 16;
const EXTRACT_SALT: &[u8] = b"Nito.network Orchard spending key";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeriveOrchardAddressRequest {
    mnemonic: SensitiveString,
    #[serde(default)]
    bip39_passphrase: SensitiveString,
    index: u32,
    #[serde(default)]
    internal: bool,
}

pub(crate) fn hmac_sha256(key: &[u8], message: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut engine = HmacEngine::<sha256::Hash>::new(key);
    engine.input(message);
    Zeroizing::new(Hmac::from_engine(engine).to_byte_array())
}

fn orchard_branch_path(internal: bool) -> String {
    format!("m/96'/0'/0'/{}", u8::from(internal))
}

pub(crate) fn branch_spending_key(
    mnemonic: &str,
    passphrase: &str,
    internal: bool,
) -> Result<SpendingKey, CryptoError> {
    // Core derives one Orchard spending key per branch. The diversifier changes
    // the recipient within that branch without changing its viewing key.
    let branch_path = orchard_branch_path(internal);
    let derivation = branch_path
        .parse::<DerivationPath>()
        .map_err(|error| CryptoError::Crypto(error.to_string()))?;
    let mut root = master_xpriv_with_passphrase(mnemonic, passphrase)?;
    let branch = root.derive_priv(&Secp256k1::signing_only(), &derivation);
    root.private_key.non_secure_erase();
    let mut branch = branch.map_err(|error| CryptoError::Crypto(error.to_string()))?;
    let secret = Zeroizing::new(branch.private_key.secret_bytes());
    branch.private_key.non_secure_erase();
    let prk = hmac_sha256(EXTRACT_SALT, secret.as_ref());

    for attempt in 0..MAX_DERIVATION_ATTEMPTS {
        let mut info = format!("{branch_path}/attempt/{attempt}").into_bytes();
        info.push(1);
        let material = hmac_sha256(prk.as_ref(), &info);
        if let Some(key) = Option::<SpendingKey>::from(SpendingKey::from_bytes(*material)) {
            return Ok(key);
        }
    }
    Err(CryptoError::Crypto(
        "Unable to derive an Orchard spending key".into(),
    ))
}

pub(crate) fn derive_orchard_address(request: &str) -> Result<Value, CryptoError> {
    let request: DeriveOrchardAddressRequest = parse_json(request)?;
    if request.index == u32::MAX {
        return Err(CryptoError::InvalidRequest(
            "Orchard index out of range".into(),
        ));
    }
    let viewing_key = FullViewingKey::from(&branch_spending_key(
        &request.mnemonic,
        &request.bip39_passphrase,
        request.internal,
    )?);
    let scope = if request.internal {
        Scope::Internal
    } else {
        Scope::External
    };
    let address = viewing_key.address_at(request.index, scope);
    // Core's hdkeypath appends the diversifier index to the spending key's branch.
    Ok(json!({
        "rawAddressHex": hex::encode(address.to_raw_address_bytes()),
        "path": format!("{}/{}", orchard_branch_path(request.internal), request.index),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MNEMONIC: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    #[test]
    fn matches_nito_core_account_zero_external_indices() {
        // Payload bytes decoded from two addresses issued by Nito Core on
        // isolated regtest using this public BIP39 test vector.
        let expected = [
            "45f80523851bed2013e409e5aad33d41d368b9bf7de876ef6554b5c5282ceacac29f659d9e91b250e11baf",
            "50a73a3b2f67b4947b37a4ba5831b77ff9038db249df1a22aa82b6fd0c3ce45b9b5b7f1ea76d3ac5dc6018",
        ];
        for (index, expected) in expected.into_iter().enumerate() {
            let response = derive_orchard_address(
                &json!({ "mnemonic": MNEMONIC, "index": index }).to_string(),
            )
            .unwrap();
            assert_eq!(response["rawAddressHex"], expected);
            assert_eq!(response["path"], format!("m/96'/0'/0'/0/{index}"));
        }
    }
}
