// The caller passes a private, checksum-verified Buffer. Holding its Node
// reference pins this generation, even when the file is replaced or removed.
use napi::{
    bindgen_prelude::{Buffer, Uint32Array},
    Error, Result,
};
use napi_derive::napi;
use std::collections::HashMap;

fn invalid() -> Error {
    Error::from_reason("invalid navigation directory")
}
fn word(bytes: &[u8], offset: usize) -> Result<usize> {
    Ok(u32::from_le_bytes(
        bytes
            .get(offset..offset + 4)
            .ok_or_else(invalid)?
            .try_into()
            .unwrap(),
    ) as usize)
}

// Each entry is a length-prefixed key and a list of row ordinals, or
// metadata posting tuples. The offset table ends with a sentinel.
fn entry(bytes: &[u8], i: usize) -> Result<(&[u8], &[u8])> {
    let start = word(bytes, 4 + i * 4)?;
    let end = word(bytes, 8 + i * 4)?;
    let split = start + 4 + word(bytes, start)?;
    Ok((
        bytes.get(start + 4..split).ok_or_else(invalid)?,
        bytes.get(split..end).ok_or_else(invalid)?,
    ))
}

#[napi]
pub struct NavigationDirectory {
    bytes: Buffer,
    count: usize,
}

#[napi(object)]
pub struct NavigationHit {
    pub id: u32,
    pub score: f64,
}

impl NavigationDirectory {
    fn lookup(&self, key: &[u8]) -> Result<&[u8]> {
        let (mut low, mut high) = (0, self.count);
        while low < high {
            let mid = (low + high) / 2;
            let (candidate, values) = entry(&self.bytes, mid)?;
            match candidate.cmp(key) {
                std::cmp::Ordering::Equal => return Ok(values),
                std::cmp::Ordering::Less => low = mid + 1,
                std::cmp::Ordering::Greater => high = mid,
            }
        }
        Ok(&[])
    }
}

#[napi]
impl NavigationDirectory {
    #[napi(constructor)]
    pub fn new(bytes: Buffer, symbols: u32, edges: u32) -> Result<Self> {
        let count = word(&bytes, 0)?;
        if word(&bytes, 4)? != 8 + 4 * count || word(&bytes, 4 + 4 * count)? != bytes.len() {
            return Err(invalid());
        }
        let mut last = &[][..];
        for i in 0..count {
            let (key, values) = entry(&bytes, i)?;
            if key <= last || values.is_empty() || !values.len().is_multiple_of(4) {
                return Err(invalid());
            }
            last = key;
            if key.starts_with(b"term:") {
                if values.len() < 32 || !values.len().is_multiple_of(16) {
                    return Err(invalid());
                }
                for p in (16..values.len()).step_by(16) {
                    if word(values, p)? >= symbols as usize
                        || word(values, p + 8)? == 0
                        || word(values, p + 8)? > word(values, p + 12)?
                    {
                        return Err(invalid());
                    }
                }
            } else {
                let limit = if key.starts_with(b"in:") || key.starts_with(b"out:") {
                    edges
                } else {
                    symbols
                };
                for p in (0..values.len()).step_by(4) {
                    if word(values, p)? >= limit as usize {
                        return Err(invalid());
                    }
                }
            }
        }
        Ok(Self { bytes, count })
    }

    // Merge endpoint lists by original row order. A self edge occurs once,
    // while distinct records with identical endpoints must survive.
    #[napi]
    pub fn select(&self, keys: Vec<String>) -> Result<Uint32Array> {
        if keys.len() > 2 {
            return Err(invalid());
        }
        let mut ids = Vec::new();
        for key in &keys {
            if key.starts_with("term:") {
                return Err(invalid());
            }
            let values = self.lookup(key.as_bytes())?;
            for p in (0..values.len()).step_by(4) {
                ids.push(word(values, p)? as u32);
            }
        }
        if keys.len() > 1 {
            ids.sort_unstable();
            ids.dedup();
        }
        Ok(ids.into())
    }

    #[napi]
    pub fn rank(&self, terms: Vec<String>) -> Result<Vec<NavigationHit>> {
        let mut scores = HashMap::new();
        for term in terms {
            let values = self.lookup(format!("term:{term}").as_bytes())?;
            if values.is_empty() {
                continue;
            }
            let idf = f64::from_le_bytes(values[0..8].try_into().unwrap());
            let avg = f64::from_le_bytes(values[8..16].try_into().unwrap());
            if !avg.is_finite() || avg <= 0.0 || !idf.is_finite() || idf <= 0.0 {
                return Err(invalid());
            }
            for p in (16..values.len()).step_by(16) {
                let id = word(values, p)?;
                let tie = word(values, p + 4)?;
                let tf = word(values, p + 8)? as f64;
                let length = word(values, p + 12)? as f64;
                let denominator = tf + 1.2 * (0.25 + 0.75 * (length / avg));
                *scores.entry((tie, id)).or_insert(0.0_f64) += idf * ((tf * 2.2) / denominator);
            }
        }
        let mut hits: Vec<_> = scores.into_iter().collect();
        hits.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        Ok(hits
            .into_iter()
            .map(|((_, id), score)| NavigationHit {
                id: id as u32,
                score,
            })
            .collect())
    }
}
