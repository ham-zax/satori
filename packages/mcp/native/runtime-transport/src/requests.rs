use crate::budget::{ByteBudget, Reservation};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum RpcId {
    Text(String),
    Number(u64),
}

impl RpcId {
    pub fn from_value(value: &Value) -> Result<Self, String> {
        match value {
            Value::String(text) => Ok(Self::Text(text.clone())),
            Value::Number(number) => {
                let value = number.as_f64().ok_or("invalid JSON-RPC numeric ID")?;
                let normalized = if value == 0.0 { 0.0 } else { value };
                Ok(Self::Number(normalized.to_bits()))
            }
            _ => Err("JSON-RPC request ID must be a string or number".into()),
        }
    }

    fn bytes(&self) -> usize {
        match self {
            Self::Text(text) => text.len() + 1,
            Self::Number(_) => 9,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Direction {
    Client,
    Engine,
}

#[derive(Debug)]
pub enum RequestAdmissionError {
    Rejected(&'static str),
    Internal(String),
}

impl From<RequestAdmissionError> for String {
    fn from(error: RequestAdmissionError) -> Self {
        match error {
            RequestAdmissionError::Rejected(message) => message.into(),
            RequestAdmissionError::Internal(message) => message,
        }
    }
}

struct Pending {
    responding: bool,
    token: Option<String>,
    _reservation: Reservation,
}

pub struct RequestLedger {
    maximum: usize,
    budget: ByteBudget,
    client: HashMap<RpcId, Pending>,
    engine: HashMap<RpcId, Pending>,
}

impl RequestLedger {
    pub fn new(maximum: usize, budget: ByteBudget) -> Self {
        Self { maximum, budget, client: HashMap::new(), engine: HashMap::new() }
    }

    fn map(&self, direction: Direction) -> &HashMap<RpcId, Pending> {
        match direction { Direction::Client => &self.client, Direction::Engine => &self.engine }
    }

    fn map_mut(&mut self, direction: Direction) -> &mut HashMap<RpcId, Pending> {
        match direction { Direction::Client => &mut self.client, Direction::Engine => &mut self.engine }
    }

    pub fn admit(&mut self, direction: Direction, id: RpcId) -> Result<(), String> {
        self.insert(direction, id, None).map_err(String::from)
    }

    fn insert(&mut self, direction: Direction, id: RpcId, token: Option<String>) -> Result<(), RequestAdmissionError> {
        let pending = self.map(direction);
        if pending.contains_key(&id) { return Err(RequestAdmissionError::Rejected("duplicate JSON-RPC request ID")); }
        if pending.len() >= self.maximum { return Err(RequestAdmissionError::Rejected("too many pending JSON-RPC requests")); }
        let reservation = self.budget.reserve(id.bytes() + token.as_ref().map_or(0, String::len))
            .map_err(RequestAdmissionError::Internal)?;
        self.map_mut(direction).insert(id, Pending { responding: false, token, _reservation: reservation });
        Ok(())
    }

    pub fn admit_client(&mut self, id: RpcId, token: String) -> Result<(), RequestAdmissionError> {
        if !crate::protocol::is_hex(&token, crate::protocol::REQUEST_TOKEN_LEN) {
            return Err(RequestAdmissionError::Internal("invalid native request token".into()));
        }
        self.insert(Direction::Client, id, Some(token))
    }

    pub fn request_token(&self, id: &RpcId) -> Option<&str> {
        self.client.get(id)?.token.as_deref()
    }

    pub fn settle_cancelled(&mut self, id: &RpcId, token: &str) -> Result<(), String> {
        let pending = self.client.get(id).ok_or("cancelled settlement has no pending request")?;
        if pending.token.as_deref() != Some(token) {
            return Err("cancelled settlement token does not match pending request".into());
        }
        if pending.responding {
            return Err("cancelled settlement conflicts with a queued response".into());
        }
        self.client.remove(id);
        Ok(())
    }

    pub fn begin_response(&mut self, direction: Direction, id: &RpcId) -> Result<(), String> {
        let pending = self.map_mut(direction).get_mut(id).ok_or("response has no pending request")?;
        if pending.responding { return Err("duplicate response for pending request".into()); }
        pending.responding = true;
        Ok(())
    }

    pub fn finish_response(&mut self, direction: Direction, id: &RpcId) -> Result<(), String> {
        let pending = self.map(direction).get(id).ok_or("delivery has no pending request")?;
        if !pending.responding { return Err("response was not queued for delivery".into()); }
        self.map_mut(direction).remove(id);
        Ok(())
    }

    pub fn pending(&self, direction: Direction) -> usize {
        self.map(direction).len()
    }

    pub fn is_drained(&self) -> bool {
        self.client.is_empty() && self.engine.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text(value: &str) -> RpcId { RpcId::Text(value.into()) }

    #[test]
    fn cancellation_settlement_requires_the_admitted_token_and_releases_once() {
        let budget = ByteBudget::new(128);
        let mut ledger = RequestLedger::new(2, budget.clone());
        let id = text("one"); let token = "a".repeat(48);
        ledger.admit_client(id.clone(), token.clone()).unwrap();
        assert_eq!(ledger.request_token(&id), Some(token.as_str()));
        assert_eq!(budget.used(), id.bytes() + token.len());
        assert!(ledger.settle_cancelled(&id, &"b".repeat(48)).is_err());
        assert_eq!(ledger.pending(Direction::Client), 1);
        ledger.settle_cancelled(&id, &token).unwrap();
        assert!(ledger.is_drained()); assert_eq!(budget.used(), 0);
        assert!(ledger.settle_cancelled(&id, &token).is_err(), "duplicate receipt must not release another owner");
    }

    #[test]
    fn cancellation_tokens_preserve_exact_id_type_and_session_owner() {
        let mut first = RequestLedger::new(2, ByteBudget::new(256));
        let mut peer = RequestLedger::new(2, ByteBudget::new(256));
        let number = RpcId::from_value(&json!(7)).unwrap(); let string = text("7");
        first.admit_client(number.clone(), "a".repeat(48)).unwrap();
        first.admit_client(string.clone(), "b".repeat(48)).unwrap();
        peer.admit_client(number.clone(), "c".repeat(48)).unwrap();
        assert!(first.settle_cancelled(&string, &"a".repeat(48)).is_err());
        assert!(peer.settle_cancelled(&number, &"a".repeat(48)).is_err());
        first.settle_cancelled(&number, &"a".repeat(48)).unwrap();
        assert_eq!(first.pending(Direction::Client), 1);
        assert_eq!(first.request_token(&string), Some("b".repeat(48).as_str()));
        assert_eq!(peer.pending(Direction::Client), 1);
    }

    #[test]
    fn cancellation_receipts_cannot_release_reused_ids_or_queued_responses() {
        let mut ledger = RequestLedger::new(1, ByteBudget::new(128));
        let id = text("reused");
        ledger.admit_client(id.clone(), "a".repeat(48)).unwrap();
        ledger.settle_cancelled(&id, &"a".repeat(48)).unwrap();
        ledger.admit_client(id.clone(), "b".repeat(48)).unwrap();
        assert!(ledger.settle_cancelled(&id, &"a".repeat(48)).is_err());
        assert_eq!(ledger.pending(Direction::Client), 1);
        ledger.begin_response(Direction::Client, &id).unwrap();
        assert!(ledger.settle_cancelled(&id, &"b".repeat(48)).is_err(), "queued response retains delivery ownership");
        assert_eq!(ledger.pending(Direction::Client), 1);
        ledger.finish_response(Direction::Client, &id).unwrap();
        assert!(ledger.settle_cancelled(&id, &"b".repeat(48)).is_err());
    }

    #[test]
    fn cancellation_receipts_cannot_settle_unsolicited_or_reverse_requests() {
        let mut ledger = RequestLedger::new(2, ByteBudget::new(256));
        let id = text("reverse");
        assert!(ledger.settle_cancelled(&id, &"a".repeat(48)).is_err());
        ledger.admit(Direction::Engine, id.clone()).unwrap();
        assert!(ledger.settle_cancelled(&id, &"a".repeat(48)).is_err());
        assert_eq!(ledger.pending(Direction::Engine), 1);
        assert_eq!(ledger.pending(Direction::Client), 0);
    }

    #[test]
    fn cancellation_token_validation_and_budget_fail_before_admission() {
        let budget = ByteBudget::new(64);
        let mut ledger = RequestLedger::new(2, budget.clone());
        for token in [String::new(), "a".repeat(47), "x".repeat(48), "a".repeat(49)] {
            assert!(ledger.admit_client(text("one"), token).is_err());
            assert!(ledger.is_drained()); assert_eq!(budget.used(), 0);
        }
        assert!(ledger.admit_client(text(&"x".repeat(17)), "a".repeat(48)).is_err());
        assert!(ledger.is_drained()); assert_eq!(budget.used(), 0);
    }

    #[test]
    fn duplicate_id_rejects_without_replacing_the_existing_request() {
        let budget = ByteBudget::new(64);
        let mut ledger = RequestLedger::new(2, budget.clone());
        ledger.admit(Direction::Client, text("one")).unwrap();
        let before = budget.used();
        assert!(ledger.admit(Direction::Client, text("one")).is_err());
        assert_eq!(ledger.pending(Direction::Client), 1);
        assert_eq!(budget.used(), before);
    }

    #[test]
    fn each_direction_has_an_independent_count_limit() {
        let mut ledger = RequestLedger::new(1, ByteBudget::new(64));
        ledger.admit(Direction::Client, text("same")).unwrap();
        ledger.admit(Direction::Engine, text("same")).unwrap();
        assert!(ledger.admit(Direction::Client, text("other")).is_err());
        assert!(ledger.admit(Direction::Engine, text("other")).is_err());
        assert_eq!(ledger.pending(Direction::Client), 1);
        assert_eq!(ledger.pending(Direction::Engine), 1);
    }

    #[test]
    fn queued_response_keeps_the_request_pending_until_output_delivery() {
        let mut ledger = RequestLedger::new(2, ByteBudget::new(64));
        let id = text("one");
        ledger.admit(Direction::Client, id.clone()).unwrap();
        ledger.begin_response(Direction::Client, &id).unwrap();
        assert!(!ledger.is_drained());
        ledger.finish_response(Direction::Client, &id).unwrap();
        assert!(ledger.is_drained());
    }

    #[test]
    fn unmatched_or_duplicate_response_cannot_satisfy_quiescence() {
        let mut ledger = RequestLedger::new(2, ByteBudget::new(64));
        let id = text("one");
        ledger.admit(Direction::Client, id.clone()).unwrap();
        assert!(ledger.begin_response(Direction::Client, &text("other")).is_err());
        ledger.begin_response(Direction::Client, &id).unwrap();
        assert!(ledger.begin_response(Direction::Client, &id).is_err());
        assert!(!ledger.is_drained());
    }

    #[test]
    fn delivery_ack_without_queued_response_cannot_release_an_operation() {
        let mut ledger = RequestLedger::new(2, ByteBudget::new(64));
        let id = text("one");
        ledger.admit(Direction::Client, id.clone()).unwrap();
        assert!(ledger.finish_response(Direction::Client, &id).is_err());
        assert!(!ledger.is_drained());
    }

    #[test]
    fn string_and_numeric_ids_remain_distinct() {
        let mut ledger = RequestLedger::new(2, ByteBudget::new(64));
        ledger.admit(Direction::Client, RpcId::from_value(&json!(1)).unwrap()).unwrap();
        ledger.admit(Direction::Client, RpcId::from_value(&json!("1")).unwrap()).unwrap();
        assert_eq!(ledger.pending(Direction::Client), 2);
    }

    #[test]
    fn numeric_negative_zero_matches_javascript_id_identity() {
        assert_eq!(RpcId::from_value(&json!(-0.0)).unwrap(), RpcId::from_value(&json!(0)).unwrap());
    }

    #[test]
    fn invalid_ids_fail_before_admission() {
        for value in [Value::Null, json!(true), json!({}), json!([])] {
            assert!(RpcId::from_value(&value).is_err());
        }
    }

    #[test]
    fn request_id_storage_uses_the_same_global_byte_budget() {
        let budget = ByteBudget::new(4);
        let mut ledger = RequestLedger::new(2, budget.clone());
        assert!(ledger.admit(Direction::Client, text("12345")).is_err());
        assert!(ledger.is_drained());
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn session_drop_releases_both_directions() {
        let budget = ByteBudget::new(64);
        let mut ledger = RequestLedger::new(2, budget.clone());
        ledger.admit(Direction::Client, text("one")).unwrap();
        ledger.admit(Direction::Engine, text("two")).unwrap();
        assert!(budget.used() > 0);
        drop(ledger);
        assert_eq!(budget.used(), 0);
    }
}
