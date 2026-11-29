use crate::budget::{ByteBudget, Reservation};
use crate::framing::Frame;
use std::collections::VecDeque;
use std::io::{self, Write};

struct Packet<T> {
    parts: Vec<Frame>,
    part: usize,
    offset: usize,
    completion: Option<T>,
    _overhead: Reservation,
}
pub struct OutputQueue<T> {
    budget: ByteBudget,
    packets: VecDeque<Packet<T>>,
    remaining: usize,
}
impl<T> OutputQueue<T> {
    pub fn new(budget: ByteBudget) -> Self {
        Self { budget, packets: VecDeque::new(), remaining: 0 }
    }
    pub fn len(&self) -> usize { self.remaining }
    /// Shared-budget wire bytes only; raw checkpoint segments retain their separate charge.
    pub fn buffered_bytes(&self) -> usize {
        self.packets.iter().map(|packet| packet.parts.iter().enumerate().skip(packet.part)
            .filter(|(_, frame)| frame.charged_to(&self.budget))
            .map(|(index, frame)| frame.len() - if index == packet.part { packet.offset } else { 0 })
            .sum::<usize>()).sum()
    }
    pub fn is_empty(&self) -> bool { self.packets.is_empty() }
    pub fn push(&mut self, parts: Vec<Frame>, completion: Option<T>) -> Result<(), String> {
        if parts.len() > 4 { return Err("too many native packet segments".into()); }
        let overhead = self.budget.reserve(128)?;
        let length = parts.iter().try_fold(0usize, |n, part| n.checked_add(part.len())).ok_or("native packet size overflow")?;
        self.remaining = self.remaining.checked_add(length).ok_or("native queue size overflow")?;
        self.packets.push_back(Packet { parts, part: 0, offset: 0, completion, _overhead: overhead });
        Ok(())
    }
    /** Bounded work per poll turn. Completion is returned only after every byte was written. */
    pub fn flush(&mut self, output: &mut impl Write) -> io::Result<Vec<T>> {
        let mut completed = Vec::new();
        let mut written = 0usize;
        loop {
            if completed.len() >= 256 { break; }
            let Some(packet) = self.packets.front_mut() else { break; };
            if packet.part == packet.parts.len() {
                let mut packet = self.packets.pop_front().unwrap();
                if let Some(value) = packet.completion.take() { completed.push(value); }
                continue;
            }
            let bytes = &packet.parts[packet.part].bytes()[packet.offset..];
            if bytes.is_empty() { packet.part += 1; packet.offset = 0; continue; }
            if written >= 256 * 1024 { break; }
            match output.write(&bytes[..bytes.len().min(64 * 1024)]) {
                Ok(0) => return Err(io::Error::new(io::ErrorKind::WriteZero, "native output closed")),
                Ok(count) => { packet.offset += count; self.remaining -= count; written += count; }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(completed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Limited { bytes: Vec<u8>, allowance: usize }
    impl Write for Limited {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.allowance == 0 { return Err(io::ErrorKind::WouldBlock.into()); }
            let count = bytes.len().min(self.allowance); self.bytes.extend_from_slice(&bytes[..count]); self.allowance -= count; Ok(count)
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }
    #[test]
    fn partial_output_keeps_pending_until_the_last_segment_is_delivered() {
        let budget = ByteBudget::new(1024);
        let mut queue = OutputQueue::new(budget.clone());
        queue.push(vec![Frame::from_vec(b"abc".to_vec(), &budget).unwrap(), Frame::from_vec(b"def".to_vec(), &budget).unwrap()], Some(7)).unwrap();
        let mut output = Limited { bytes: Vec::new(), allowance: 4 };
        assert!(queue.flush(&mut output).unwrap().is_empty());
        assert_eq!(output.bytes, b"abcd"); assert_eq!(queue.len(), 2); assert!(!queue.is_empty());
        output.allowance = 2;
        assert_eq!(queue.flush(&mut output).unwrap(), vec![7]);
        assert_eq!(output.bytes, b"abcdef"); assert!(queue.is_empty()); assert_eq!(budget.used(), 0);
    }
    #[test]
    fn output_at_the_turn_byte_boundary_completes_before_the_next_read() {
        let budget = ByteBudget::new(300 * 1024);
        let mut queue = OutputQueue::new(budget.clone());
        queue.push(vec![Frame::from_vec(vec![b'x'; 256 * 1024], &budget).unwrap()], Some(9)).unwrap();
        let mut output = Vec::new();
        assert_eq!(queue.flush(&mut output).unwrap(), vec![9]);
        assert_eq!(output.len(), 256 * 1024);
        assert!(queue.is_empty());
        assert_eq!(budget.used(), 0);
    }
    #[test]
    fn raw_checkpoint_output_keeps_its_separate_charge_and_prevents_drain() {
        let budget = ByteBudget::new(1024);
        let checkpoint = ByteBudget::new(1024);
        let mut queue: OutputQueue<()> = OutputQueue::new(budget.clone());
        queue.push(vec![Frame::from_vec(b"abc".to_vec(), &budget).unwrap(),
            Frame::from_vec(b"123456".to_vec(), &checkpoint).unwrap()], None).unwrap();
        assert_eq!(queue.buffered_bytes(), 3);
        assert_eq!(queue.len(), 9);
        assert_eq!(checkpoint.used(), 6);
        let mut output = Limited { bytes: Vec::new(), allowance: 4 };
        queue.flush(&mut output).unwrap();
        assert_eq!(queue.buffered_bytes(), 0);
        assert_eq!(queue.len(), 5);
        assert!(!queue.is_empty(), "partial raw checkpoint output is still pending transport");
        assert_eq!(checkpoint.used(), 6, "the entire body stays owned until delivery completes");
        output.allowance = 5;queue.flush(&mut output).unwrap();
        assert!(queue.is_empty());assert_eq!(checkpoint.used(), 0);assert_eq!(budget.used(), 0);
    }
    #[test]
    fn empty_notification_packets_still_use_the_global_item_budget() {
        let budget = ByteBudget::new(256);
        let mut queue: OutputQueue<()> = OutputQueue::new(budget.clone());
        queue.push(vec![], None).unwrap(); queue.push(vec![], None).unwrap();
        assert!(queue.push(vec![], None).is_err());
        drop(queue); assert_eq!(budget.used(), 0);
    }
}
