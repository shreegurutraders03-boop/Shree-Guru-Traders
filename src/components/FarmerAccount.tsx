import { settlementKey } from '../shared/loanAllocation';
import React, { useEffect, useState } from 'react';
import type { FarmerPattiRecord, LoanRecord, LoanTransactionRecord, PartyLedgerStatement, PartyRecord } from '../shared/types';
import { formatDateDDMMYYYY as date, formatINR as money, rupeesToPaise } from '../shared/math';

export interface FarmerData {
  loans: LoanRecord[];
  transactions: LoanTransactionRecord[];
  pattis: FarmerPattiRecord[];
  credits: Record<string, number>;
  asOf: string;
}

export type CashSettlement = (input: {
  farmerId: string; date: string; amountPaise: number; refund: boolean; paymentMode: string;
  bankAccountId?: string; referenceNo?: string; notes?: string; key: string;
}) => Promise<{heldPaise: number; recoveredPaise: number; refundedPaise: number}>;

export function FarmerAccount({data, id, settle}: {data: FarmerData; id: string; settle?: CashSettlement}) {
  const loans = data.loans.filter(l => l.farmerId === id && l.disbursementDate <= data.asOf);
  const active = loans.filter(l => l.status === 'ACTIVE');
  const principal = active.reduce((s,l) => s+l.principalOutstandingPaise, 0);
  const interest = active.reduce((s,l) => s+l.accruedInterestAsOfTodayPaise, 0);
  const pending = data.pattis.filter(p => p.farmerId === id && p.balancePayablePaise > 0);
  const crop = pending.reduce((s,p) => s+p.balancePayablePaise, 0);
  const credit = data.credits[id] || 0;
  const [amount,setAmount] = useState('');
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const [key,setKey] = useState(() => settlementKey());
  async function post(refund: boolean) {
    if (!settle || busy) return;
    setBusy(true);
    try {
      if (!/^\d+(?:\.\d{1,2})?$/.test(amount.trim())) throw new Error('Enter a positive amount with up to two decimal places.');
      const result = await settle({farmerId:id,date:data.asOf,amountPaise:rupeesToPaise(amount),refund,paymentMode:'CASH',key});
      setAmount('');
      setKey(settlementKey());
      setMessage(refund ? money(result.refundedPaise)+' returned' :
        money(result.recoveredPaise)+' applied to loans · '+money(result.heldPaise)+' held for farmer');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Unable to post'); }
    finally { setBusy(false); }
  }
  if (!id) return null;
  return <section className="@container my-3 space-y-3 rounded-2xl border border-slate-200 bg-white p-4 text-xs text-slate-700">
    <div className="flex flex-wrap justify-between gap-2"><strong>Farmer account · {loans.length} loans ({active.length} active)</strong>
      <span>Loan balances on {date(data.asOf)}</span></div>
    <div className="grid grid-cols-2 gap-2 @[38rem]:grid-cols-4">
      {([['Principal',principal],['Interest',interest],['Farmer owes',principal+interest],['SGT owes now',crop+credit]] as const)
        .map(([label,value],i) => <div key={label} className={'rounded-xl p-3 '+(i===3?'bg-emerald-50 text-emerald-900':i===2?'bg-amber-50 text-amber-950':'bg-slate-50')}>
          {label}<div className="mt-1 text-sm font-bold tabular-nums">{money(value)}</div></div>)}
    </div>
    <p>Unpaid Pattis {money(crop)} · Cash held {money(credit)}</p>
    {pending.map(p=><p key={p.id}>{date(p.pattiDate)} · {p.pattiNo} · {money(p.balancePayablePaise)} payable via Direct Settlement</p>)}
    {loans.length > 0 && <div className="max-h-80 overflow-auto">
      {loans.map(l=><details key={l.id} className="border-t border-slate-100 py-2">
        <summary className="cursor-pointer leading-6"><strong>{l.loanNo}</strong> · {l.status} · Issued {date(l.disbursementDate)} · {money(l.principalPaise)}
          <span className="block pl-4">{l.dueDate ? 'Due '+date(l.dueDate) : 'No due date set'} · {l.interestRateBps/100}% {l.rateUnit} · Principal {money(l.principalOutstandingPaise)} + Interest {money(l.accruedInterestAsOfTodayPaise)} = <b>{money(l.totalOutstandingAsOfTodayPaise)}</b></span></summary>
        <div className="space-y-2 bg-slate-50 p-3">{data.transactions.filter(t=>t.loanId===l.id && t.transactionDate<=data.asOf)
          .sort((a,b)=>a.transactionDate.localeCompare(b.transactionDate)||a.createdAt.localeCompare(b.createdAt))
          .map(t=><p key={t.id}>{date(t.transactionDate)} · {t.txnType.replaceAll('_',' ')} · {t.txnNo} · <b>{money(t.totalAmountPaise)}</b>
            <br/>Principal {money(t.principalComponentPaise)} · Interest {money(t.interestComponentPaise)} · {t.txnType==='PATTI_RECOVERY'?'Crop adjustment':t.paymentMode} · {t.referenceNo} {t.notes}</p>)}</div>
      </details>)}
    </div>}
    {settle && <details><summary className="cursor-pointer font-semibold text-blue-700">Receive cash or return held cash</summary>
      <p className="my-2">Cash received pays the oldest loans first. SGT holds any surplus until returned. Use Direct Settlement for unpaid crops.</p>
      <div className="flex flex-wrap gap-2">
        <input aria-label="Cash amount in rupees" className="apple-input w-36" type="text" inputMode="decimal" onKeyDown={e=>{if(e.key==='Enter')e.preventDefault()}} placeholder="Amount (₹)" value={amount} onChange={e=>setAmount(e.target.value)}/>
        <button type="button" className="rounded-lg bg-blue-600 px-3 py-2 text-white" disabled={busy||!amount} onClick={()=>post(false)}>Receive cash</button>
        {credit>0 && <button type="button" className="rounded-lg border px-3" disabled={busy||!amount} onClick={()=>post(true)}>Return cash</button>}
      </div><p role="status">{message}</p></details>}
  </section>;
}

export function FarmerPages({parties,data,load}: {parties:PartyRecord[];data:FarmerData;load:(id:string)=>Promise<PartyLedgerStatement>}) {
  const farmers = parties.filter(p=>p.partyType==='FARMER');
  const [selected,setSelected] = useState('');
  const index = Math.max(0,farmers.findIndex(f=>f.id===selected));
  const id = farmers[index]?.id;
  const [statement,setStatement] = useState<PartyLedgerStatement>();
  const [error,setError] = useState('');
  useEffect(()=>{
    let live=true;
    setStatement(undefined); setError('');
    if (id) load(id).then(s=>{if(live)setStatement(s)}).catch(err=>{if(live)setError(err.message)});
    return ()=>{live=false};
  },[id,load]);
  if(!id) return <p>Register a farmer to open a Khata page.</p>;
  const s=statement?.party.id===id ? statement : undefined;
  return <section className="min-w-0 space-y-3 rounded-2xl bg-white p-4 text-sm">
    <div className="flex flex-wrap items-center gap-3">
      <button disabled={!index} className="disabled:opacity-40" onClick={()=>setSelected(farmers[index-1].id)}>← Previous</button>
      <select aria-label="Farmer Khata page" value={id} className="apple-input max-w-full" onChange={e=>setSelected(e.target.value)}>
        {farmers.map(f=><option key={f.id} value={f.id}>{f.name} · {f.partyCode} · {f.village}</option>)}</select>
      <span>Page {index+1} of {farmers.length}</span>
      <button disabled={index===farmers.length-1} className="disabled:opacity-40" onClick={()=>setSelected(farmers[index+1].id)}>Next →</button>
    </div>
    <FarmerAccount key={id} data={data} id={id}/>
    {!s ? <p>{error||'Loading entries…'}</p> : <>
      <p>Posted debits {money(s.periodTotalDebitPaise)} · Credits {money(s.periodTotalCreditPaise)} · <strong>Closing {money(s.closingBalancePaise)} {s.closingBalanceType}</strong></p>
      <p className="text-xs text-slate-500">DR means due to SGT. CR means due to the farmer. Accrued interest appears above. Detail rows explain the entry without counting it twice.</p>
      <div className="overflow-auto"><table className="w-full text-left text-xs tabular-nums"><thead><tr>
        {['Date','Document','Description','Debit','Credit','Balance'].map(h=><th key={h} className="p-2">{h}</th>)}
      </tr></thead><tbody>{s.lines.map(l=><tr key={l.lineId} className="border-t border-slate-100">
        <td className="whitespace-nowrap p-2">{date(l.transactionDate)}</td><td className="p-2">{l.entryNo}<br/>{l.sourceId}</td>
        <td className="p-2">{l.narration}<br/>{l.accountNameEn}</td>
        <td className="p-2">{l.debitPaise?money(l.debitPaise):'—'}</td><td className="p-2">{l.creditPaise?money(l.creditPaise):'—'}</td>
        <td className="whitespace-nowrap p-2">{money(l.runningBalancePaise)} {l.runningBalanceType}</td></tr>)}</tbody></table></div>
      {!s.lines.length && <p>No posted entries.</p>}
    </>}
  </section>;
}
