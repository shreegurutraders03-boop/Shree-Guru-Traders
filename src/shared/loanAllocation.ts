import type { LoanRecord } from './types';

// getRandomValues also works on local network deployments without crypto.randomUUID.
export function settlementKey() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), n=>n.toString(16).padStart(8,'0')).join('');
}

export function allocateLoans(loans: LoanRecord[], available: number) {
  if (!Number.isSafeInteger(available) || available < 0) throw new Error('Invalid recovery amount.');
  const ordered = loans.filter(l => l.status === 'ACTIVE' && l.totalOutstandingAsOfTodayPaise > 0)
    .sort((a, b) => a.disbursementDate.localeCompare(b.disbursementDate)
      || a.createdAt.localeCompare(b.createdAt) || a.loanNo.localeCompare(b.loanNo));
  let principal = 0, interest = 0, due = 0;
  const allocations = ordered.map(loan => {
    due += loan.totalOutstandingAsOfTodayPaise;
    const amount = Math.min(available, loan.totalOutstandingAsOfTodayPaise);
    const p = loan.repaymentOrder === 'INTEREST_FIRST'
      ? Math.max(0, amount - loan.accruedInterestAsOfTodayPaise)
      : Math.min(amount, loan.principalOutstandingPaise);
    principal += p;
    interest += amount - p;
    available -= amount;
    return { loan, amount, principal: p, interest: amount - p };
  }).filter(a => a.amount > 0);
  return { allocations, principal, interest, due, recovered: principal + interest, remaining: due - principal - interest };
}
