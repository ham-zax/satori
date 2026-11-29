use crate::budget::{ByteBudget, Reservation};

use std::ops::Range;
use std::sync::Arc;

#[derive(Debug)]
struct Storage {
    bytes: Vec<u8>,
    _reservation: Reservation,
}

/** Immutable shared views keep one charge until the last output/custody owner drops. */
#[derive(Clone, Debug)]
pub struct Frame {
    storage: Arc<Storage>,
    range: Range<usize>,
}

impl Frame {
    pub fn from_reserved(bytes: Vec<u8>, reservation: Reservation) -> Self {
        assert_eq!(bytes.len(), reservation.bytes());
        let length = bytes.len();
        Self { storage: Arc::new(Storage { bytes, _reservation: reservation }), range: 0..length }
    }

    pub fn from_vec(bytes: Vec<u8>, budget: &ByteBudget) -> Result<Self, String> {
        let reservation = budget.reserve(bytes.len())?;
        Ok(Self::from_reserved(bytes, reservation))
    }

    pub fn bytes(&self) -> &[u8] { &self.storage.bytes[self.range.clone()] }
    pub fn len(&self) -> usize { self.range.len() }
    pub fn is_empty(&self) -> bool { self.range.is_empty() }
    pub(crate) fn charged_to(&self, budget: &ByteBudget) -> bool { self.storage._reservation.belongs_to(budget) }

    pub fn slice(&self, range: Range<usize>) -> Result<Self, String> {
        if range.start > range.end || range.end > self.len() { return Err("invalid native frame range".into()); }
        Ok(Self { storage: self.storage.clone(), range: self.range.start + range.start..self.range.start + range.end })
    }
}

pub struct LineDecoder {
    maximum: usize,
    budget: ByteBudget,
    partial: Vec<u8>,
    reservation: Reservation,
}

impl LineDecoder {
    pub fn new(maximum: usize, budget: ByteBudget) -> Self {
        let reservation = budget.reserve(0).expect("zero reservation");
        Self { maximum, budget, partial: Vec::new(), reservation }
    }

    pub fn partial_bytes(&self) -> usize {
        self.partial.len()
    }

    pub fn feed(
        &mut self,
        input: &[u8],
        mut on_frame: impl FnMut(Frame) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut remaining = input;
        while !remaining.is_empty() {
            let newline = remaining.iter().position(|byte| *byte == b'\n');
            let segment_len = newline.unwrap_or(remaining.len());
            let line_room = self.maximum.saturating_sub(self.partial.len());
            let budget_room = self.budget.maximum().saturating_sub(self.budget.used());
            let take = segment_len.min(line_room).min(budget_room);
            if take > 0 {
                self.reservation.grow(take)?;
                self.partial.try_reserve_exact(take)
                    .map_err(|error| format!("cannot allocate bounded native frame: {error}"))?;
                self.partial.extend_from_slice(&remaining[..take]);
                remaining = &remaining[take..];
            }
            if take < segment_len {
                return Err(if line_room <= budget_room {
                    format!("native frame exceeds {} bytes", self.maximum)
                } else {
                    format!("native buffered byte limit exceeded ({})", self.budget.maximum())
                });
            }
            if newline.is_some() {
                remaining = &remaining[1..];
                let bytes = std::mem::take(&mut self.partial);
                let next = self.budget.reserve(0)?;
                let reservation = std::mem::replace(&mut self.reservation, next);
                on_frame(Frame::from_reserved(bytes, reservation))?;
            }
        }
        Ok(())
    }

    pub fn finish(&self) -> Result<(), String> {
        if self.partial.is_empty() {
            Ok(())
        } else {
            Err("EOF in a partial native frame".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maximum_frame_is_allowed_but_next_byte_fails_before_allocation() {
        let budget = ByteBudget::new(32);
        let mut decoder = LineDecoder::new(4, budget.clone());
        let mut frames = Vec::new();
        decoder.feed(b"abcd\n", |frame| { frames.push(frame); Ok(()) }).unwrap();
        assert_eq!(frames[0].bytes(), b"abcd");
        assert_eq!(budget.used(), 4);
        assert!(decoder.feed(b"abcde", |_| Ok(())).is_err());
        assert_eq!(decoder.partial_bytes(), 4);
    }

    #[test]
    fn fragmented_frames_are_delivered_once_and_keep_budget_until_consumed() {
        let budget = ByteBudget::new(32);
        let mut decoder = LineDecoder::new(16, budget.clone());
        let mut frames = Vec::new();
        decoder.feed(b"ab", |frame| { frames.push(frame); Ok(()) }).unwrap();
        assert!(frames.is_empty());
        assert_eq!(budget.used(), 2);
        decoder.feed(b"c\ndef\n", |frame| { frames.push(frame); Ok(()) }).unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].bytes(), b"abc");
        assert_eq!(frames[1].bytes(), b"def");
        assert_eq!(decoder.partial_bytes(), 0);
        assert_eq!(budget.used(), 6);
        drop(frames);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn partial_bytes_in_other_sessions_count_towards_one_limit() {
        let budget = ByteBudget::new(5);
        let mut first = LineDecoder::new(8, budget.clone());
        let mut second = LineDecoder::new(8, budget.clone());
        first.feed(b"abc", |_| Ok(())).unwrap();
        assert!(second.feed(b"def", |_| Ok(())).is_err());
        assert_eq!(first.partial_bytes(), 3);
        assert_eq!(second.partial_bytes(), 2);
        assert_eq!(budget.used(), 5);
        drop(first);
        drop(second);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn eof_with_partial_frame_is_an_error_and_cannot_count_as_drained() {
        let mut decoder = LineDecoder::new(8, ByteBudget::new(8));
        decoder.feed(b"{}", |_| Ok(())).unwrap();
        assert!(decoder.finish().is_err());
        assert_eq!(decoder.partial_bytes(), 2);
    }

    #[test]
    fn shared_slices_keep_the_original_charge_until_the_last_owner() {
        let budget = ByteBudget::new(8);
        let frame = Frame::from_vec(b"abcdef".to_vec(), &budget).unwrap();
        let nested = frame.slice(1..5).unwrap();
        assert_eq!(nested.bytes(), b"bcde");
        drop(frame);
        assert_eq!(budget.used(), 6);
        assert!(nested.slice(0..5).is_err());
        drop(nested);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn clean_eof_is_allowed() {
        let mut decoder = LineDecoder::new(8, ByteBudget::new(8));
        decoder.feed(b"{}\n", |_| Ok(())).unwrap();
        assert!(decoder.finish().is_ok());
    }
}
