import { useState, type FormEvent } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { api, apiError } from '../../api/client';
import { useFetch } from '../../lib/useFetch';
import type { TabProps } from '../EmployeeProfile';
import type { FinancialMetric } from '../../api/types';
import { Spinner, Empty, Modal, Field } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { useConfirm } from '../../components/useConfirm';
import { useToast } from '../../components/useToast';
import { fmtMoney, fmtAxis } from '../../lib/format';

export default function FinancialTab({ employee, manage }: TabProps) {
  const confirm = useConfirm();
  const toast = useToast();
  const [showAdd, setShowAdd] = useState(false);
  const { data, loading, error, reload } = useFetch(
    () => api.get(`/employees/${employee.id}/financial-growth`).then((r) => r.data.data as FinancialMetric[]),
    [employee.id],
  );

  const remove = async (m: FinancialMetric) => {
    if (!(await confirm({ title: 'Delete entry', message: 'Delete this financial-growth entry? This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api.delete(`/financial-growth/${m.id}`);
      reload();
    } catch (e) {
      toast(apiError(e), 'error');
    }
  };

  const chart = (data ?? []).map((m) => ({
    // periodDate is stored as UTC midnight (Jan-1 anchor). Read the year in UTC, or a
    // viewer west of UTC sees every entry under the PREVIOUS year.
    year: String(new Date(m.periodDate).getUTCFullYear()),
    Base: m.baseSalary,
    Bonus: m.bonus,
    Equity: m.equity,
  }));

  const first = data?.[0];
  const last = data?.[data.length - 1];
  const growth =
    first && last && first.totalCompensation > 0
      ? Math.round(((last.totalCompensation - first.totalCompensation) / first.totalCompensation) * 100)
      : null;

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>Financial growth</h2>
          <span className="card-title-sub">
            Total compensation over time
            {growth != null && first && ` · +${growth}% since ${new Date(first.periodDate).getUTCFullYear()}`}
          </span>
        </div>
        {manage && (
          <button className="btn primary sm" onClick={() => setShowAdd(true)}>
            <Icon name="plus" size={15} /> Add entry
          </button>
        )}
      </div>

      <div className="card-pad">
        {loading ? (
          <Spinner />
        ) : error ? (
          <Empty icon="alert-triangle" title="Could not load financial data" hint={error} />
        ) : !data || data.length === 0 ? (
          <Empty icon="bar-chart" title="No financial growth data" />
        ) : (
          <>
            <div
              style={{ height: 260, marginBottom: 14 }}
              role="img"
              aria-label={`Total compensation by year — base, bonus and equity.${
                growth != null ? ` Up ${growth}% since ${new Date(data[0].periodDate).getUTCFullYear()}.` : ''
              } Full data in the table below.`}
            >
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chart} margin={{ left: -4, right: 8, top: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" vertical={false} />
                  <XAxis dataKey="year" tick={{ fontSize: 11 }} stroke="var(--chart-text)" />
                  <YAxis tickFormatter={fmtAxis} tick={{ fontSize: 11 }} stroke="var(--chart-text)" />
                  <Tooltip formatter={(v) => fmtMoney(Number(v ?? 0), employee.currency)} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="Base" stackId="c" className="ser-1" fill="var(--c1)" />
                  <Bar dataKey="Bonus" stackId="c" className="ser-2" fill="var(--c2)" />
                  <Bar dataKey="Equity" stackId="c" className="ser-3" fill="var(--c3)" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th className="text-right">Base</th>
                  <th className="text-right">Bonus</th>
                  <th className="text-right">Equity</th>
                  <th className="text-right">Total comp</th>
                  {manage && (
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {[...data].reverse().map((m) => (
                  <tr key={m.id}>
                    <td>{String(new Date(m.periodDate).getUTCFullYear())}</td>
                    <td className="text-right tabular">{fmtMoney(m.baseSalary, m.currency)}</td>
                    <td className="text-right tabular">{fmtMoney(m.bonus, m.currency)}</td>
                    <td className="text-right tabular">{fmtMoney(m.equity, m.currency)}</td>
                    <td className="text-right tabular" style={{ fontWeight: 600 }}>
                      {fmtMoney(m.totalCompensation, m.currency)}
                    </td>
                    {manage && (
                      <td>
                        <button type="button" className="btn danger icon-btn" onClick={() => remove(m)} aria-label="Delete entry" title="Delete">
                          <Icon name="trash" size={15} />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      {showAdd && (
        <AddFinancialModal
          employeeId={employee.id}
          onClose={() => setShowAdd(false)}
          onSaved={() => {
            setShowAdd(false);
            reload();
          }}
        />
      )}
    </div>
  );
}

function AddFinancialModal({ employeeId, onClose, onSaved }: { employeeId: string; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    periodDate: `${new Date().getFullYear()}-01-01`,
    baseSalary: '',
    bonus: '0',
    equity: '0',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post(`/employees/${employeeId}/financial-growth`, {
        periodDate: form.periodDate,
        baseSalary: Number(form.baseSalary),
        bonus: Number(form.bonus || 0),
        equity: Number(form.equity || 0),
      });
      onSaved();
    } catch (err) {
      setError(apiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title="Add financial entry"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" form="fin-form" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      {error && <div className="error-banner">{error}</div>}
      <form id="fin-form" onSubmit={submit}>
        <Field label="Period date">
          <input className="input" type="date" required value={form.periodDate} onChange={(e) => setForm((f) => ({ ...f, periodDate: e.target.value }))} />
        </Field>
        <Field label="Base salary">
          <input className="input" type="number" min="0" required value={form.baseSalary} onChange={(e) => setForm((f) => ({ ...f, baseSalary: e.target.value }))} />
        </Field>
        <div className="form-row">
          <Field label="Bonus">
            <input className="input" type="number" min="0" value={form.bonus} onChange={(e) => setForm((f) => ({ ...f, bonus: e.target.value }))} />
          </Field>
          <Field label="Equity">
            <input className="input" type="number" min="0" value={form.equity} onChange={(e) => setForm((f) => ({ ...f, equity: e.target.value }))} />
          </Field>
        </div>
        <div className="faint" style={{ fontSize: 12 }}>
          Entries with the same period date are updated in place.
        </div>
      </form>
    </Modal>
  );
}
