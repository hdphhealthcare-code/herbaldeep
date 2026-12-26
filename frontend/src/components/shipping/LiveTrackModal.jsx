'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import usePolling from '@/hooks/usePolling';
import Modal from '@/components/ui/Modal';
import Button from '@/components/ui/Button';
import Spinner from '@/components/ui/Spinner';
import LiveBadge from '@/components/common/LiveBadge';
import TrackingDetails from './TrackingDetails';

// Live courier scans of one shipment, asked from the courier again every 30 seconds while the window is open
export default function LiveTrackModal({ order, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState(null);
  const id = order?._id;

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const res = await api.get(`/shipping/orders/${id}/track`);
      setData(res.result || { awb: res.order.shipping?.awb, status: res.order.shipping?.lastTrackStatus, history: res.order.shipping?.trackHistory || [] });
      setUpdatedAt(new Date());
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [id]);

  useEffect(() => { setData(null); setError(''); setUpdatedAt(null); load(); }, [load]);
  usePolling(load, 30000, Boolean(id));

  return (
    <Modal open={Boolean(order)} onClose={onClose} title={`Live tracking · ${order?.orderId || ''}`}
      footer={<Button onClick={onClose}>Close</Button>}>
      <div className="space-y-3">
        {updatedAt && <LiveBadge updatedAt={updatedAt} />}
        {error && <p className="rounded-lg bg-danger-soft p-3 text-sm text-danger">{error}</p>}
        {data ? <TrackingDetails data={data} /> : !error && <Spinner />}
      </div>
    </Modal>
  );
}
