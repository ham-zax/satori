use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

#[derive(Clone, Debug)]
pub struct ByteBudget(Arc<BudgetState>);

#[derive(Debug)]
struct BudgetState {
    maximum: usize,
    used: AtomicUsize,
}

#[derive(Debug)]
pub struct Reservation {
    budget: ByteBudget,
    bytes: usize,
}

impl ByteBudget {
    pub fn new(maximum: usize) -> Self {
        Self(Arc::new(BudgetState { maximum, used: AtomicUsize::new(0) }))
    }

    pub fn used(&self) -> usize {
        self.0.used.load(Ordering::Acquire)
    }

    pub fn maximum(&self) -> usize {
        self.0.maximum
    }

    pub fn reserve(&self, bytes: usize) -> Result<Reservation, String> {
        self.0.used.fetch_update(Ordering::AcqRel, Ordering::Acquire, |used| {
            used.checked_add(bytes).filter(|next| *next <= self.0.maximum)
        }).map_err(|_| format!("native buffered byte limit exceeded ({})", self.0.maximum))?;
        Ok(Reservation { budget: self.clone(), bytes })
    }
}

impl Reservation {
    pub(crate) fn belongs_to(&self, budget: &ByteBudget) -> bool {
        Arc::ptr_eq(&self.budget.0, &budget.0)
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn grow(&mut self, additional: usize) -> Result<(), String> {
        let total = self.bytes.checked_add(additional)
            .ok_or("native byte reservation overflow")?;
        let mut next = self.budget.reserve(additional)?;
        self.bytes = total;
        next.bytes = 0;
        Ok(())
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.budget.0.used.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_budget_rejects_a_second_owner_without_changing_either_charge() {
        let budget = ByteBudget::new(8);
        let first = budget.reserve(5).unwrap();
        assert!(budget.clone().reserve(4).is_err());
        assert_eq!(budget.used(), 5);
        drop(first);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn exact_limit_is_admitted_and_drop_releases_it() {
        let budget = ByteBudget::new(8);
        let charge = budget.reserve(8).unwrap();
        assert_eq!(charge.bytes(), 8);
        assert_eq!(budget.used(), 8);
        drop(charge);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn failed_growth_keeps_the_original_reservation() {
        let budget = ByteBudget::new(8);
        let mut charge = budget.reserve(5).unwrap();
        assert!(charge.grow(4).is_err());
        assert_eq!(charge.bytes(), 5);
        assert_eq!(budget.used(), 5);
    }

    #[test]
    fn successful_growth_has_one_owner_until_drop() {
        let budget = ByteBudget::new(8);
        let mut charge = budget.reserve(3).unwrap();
        charge.grow(5).unwrap();
        assert_eq!(charge.bytes(), 8);
        assert_eq!(budget.used(), 8);
        drop(charge);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn oversized_integer_is_rejected_before_accounting_can_wrap() {
        let budget = ByteBudget::new(8);
        let _charge = budget.reserve(1).unwrap();
        assert!(budget.reserve(usize::MAX).is_err());
        assert_eq!(budget.used(), 1);
    }
}
