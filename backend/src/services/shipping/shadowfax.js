const api = require('../shadowfaxApi');
const ApiError = require('../../utils/ApiError');
const { digits, optional, requireCustomerAddress } = require('./common');

/**
 * Shadowfax provider (forward logistics, seller pickup).
 * Flow: pincode serviceability -> rate -> place order (AWB) -> label / track / cancel / reopen NDR
 */

// Shadowfax status codes -> wording the CRM's status mapper understands (services/shipping/statusMap.js)
const STATUS = {
  new: 'Booked', assigned_for_pickup: 'Pickup scheduled', assigned_for_seller_pickup: 'Pickup scheduled', ofp: 'Out for pickup',
  seller_initiated_delay: 'Pickup pending', seller_not_contactable: 'Pickup pending', pickup_not_attempted: 'Pickup pending',
  pickup_on_hold: 'Pickup pending', qc_failed: 'Pickup pending',
  picked: 'Picked up', received_from_client_warehouse: 'Picked up', recd_at_rev_hub: 'In transit (pickup hub)',
  recd_at_fwd_hub: 'In transit (delivery hub)', recd_at_fwd_dc: 'In transit (destination centre)', assigned_for_delivery: 'In transit (rider assigned)',
  pincode_updated: 'In transit (pincode updated)', pending_inscan: 'In transit (scan due)', reopen_ndr: 'In transit (reopened)',
  ofd: 'Out for delivery', delivered: 'Delivered', partially_delivered: 'Delivered',
  cid: 'Undelivered - customer asked for another date', nc: 'Undelivered - customer not contactable', na: 'Undelivered - delivery not attempted',
  on_hold: 'Undelivered - delivery on hold', ewb_on_hold: 'Undelivered - e-way bill needed',
  cancelled_by_customer: 'Cancelled', cancelled: 'Cancelled',
  rts: 'RTO in transit', rts_in_process: 'RTO in transit', rts_nd: 'RTO in transit', rto: 'RTO in transit', rto_nd: 'RTO in transit',
  rts_d: 'RTO delivered', rto_d: 'RTO delivered',
};
const statusText = (code) => STATUS[String(code || '').toLowerCase()] || code;

const party = (wh) => ({
  name: wh.name, contact: digits(wh.phone), address_line_1: [wh.address, wh.address2].filter(Boolean).join(', '),
  city: wh.city, pincode: Number(wh.pincode),
});

const tiers = async (service, pin) => {
  const list = await api.serviceability(service, String(pin));
  return (Array.isArray(list) ? list : []).find((r) => String(r.code) === String(pin))?.services || [];
};

async function options(q) {
  const [pickup, drop] = await Promise.all([tiers('seller_pickup', q.origin), tiers('customer_delivery', q.destination)]);
  if (!pickup.length) throw new ApiError(400, `Shadowfax: pickup pincode ${q.origin} is not serviceable`);
  if (!drop.length) throw new ApiError(400, `Shadowfax: delivery pincode ${q.destination} is not serviceable`);
  // The rate API is for prepaid-wallet clients only: without it the service is still bookable, just with no price shown
  const quote = await api.rate({
    origin_pincode: Number(q.origin), destination_pincode: Number(q.destination), service: 'forward', weight: Number(q.weight || 500) / 1000,
  }).catch(() => null);
  const rate = quote?.shipping_rate != null ? Math.round((Number(quote.shipping_rate) + Number(quote.gst || 0)) * 100) / 100 : undefined;
  return drop.map((tier) => ({ id: tier, name: `Shadowfax ${tier}`, rate }));
}

module.exports = {
  id: 'shadowfax',
  displayName: 'Shadowfax',
  autoHint: 'Shadowfax assigns the rider and route',
  capabilities: { manifest: false, ndr: false, ndrAction: true, ndrRto: true, ndrContact: true, returnReasons: false, courierList: false, returns: false },
  isConfigured: api.isConfigured,
  statusText,

  async status() {
    if (!api.isConfigured()) return { configured: false, online: false, message: 'Shadowfax API token not set in backend/.env (SHADOWFAX_API_TOKEN)' };
    try {
      await api.serviceability('customer_delivery', '110001');
      return { configured: true, online: true, message: 'API token accepted.' };
    } catch (err) {
      return { configured: true, online: false, message: err.message };
    }
  },

  rates: options,

  async serviceability({ origin, destination }) {
    try {
      const couriers = await options({ origin, destination });
      return { serviceable: true, couriers };
    } catch (err) {
      if (err.statusCode === 400 || err.status === 400) return { serviceable: false, couriers: [], reason: err.message };
      throw err;
    }
  },

  async book({ order, customer, warehouse, parcel, payment, input, ref }) {
    requireCustomerAddress(customer);
    const cod = payment.type === 'COD';
    const data = await api.book({
      order_details: {
        client_order_id: ref,
        product_value: order.totalAmount,
        total_amount: order.totalAmount,
        payment_mode: cod ? 'cod' : 'prepaid',
        cod_amount: cod ? payment.codAmount : 0,
        actual_weight: parcel.weight / 1000,
        volumetric_weight: (parcel.length * parcel.width * parcel.height) / 5000,
        order_service: input.courierId === 'Surface' ? 'Surface' : 'Regular',
        gstin_number: optional(warehouse.gstNumber),
      },
      customer_details: {
        name: customer.name,
        contact: digits(customer.mobile),
        alternate_contact: optional(digits(customer.altMobile)),
        address_line_1: [customer.address, customer.area].filter(Boolean).join(', '),
        city: customer.city,
        state: customer.state,
        pincode: Number(customer.pincode),
      },
      pickup_details: { pickup_type: 'seller', ...party(warehouse) },
      return_details: { return_type: 'seller', ...party(warehouse) },
      product_details: order.items.map((i) => ({
        sku_name: i.name, sku_id: i.sku || String(i.product), price: i.price, additional_details: { quantity: i.quantity },
      })),
    });
    const awb = data.data?.awb_number;
    if (!awb) throw new ApiError(502, 'Shadowfax accepted the request but returned no AWB number. Check the Shadowfax panel');
    return {
      awb,
      courierId: input.courierId || 'Regular',
      courierName: `Shadowfax ${input.courierId || 'Regular'}`,
      providerOrderId: ref,
      shipmentId: data.data?.id !== undefined ? String(data.data.id) : undefined,
      raw: data.data,
    };
  },

  async track(awb) {
    const data = await api.track(awb);
    const events = Array.isArray(data.tracking_details) ? data.tracking_details : [];
    return {
      awb,
      status: statusText(data.order_details?.status || events[events.length - 1]?.status_id),
      history: events.slice().reverse().map((h) => ({ // newest first
        message: [h.status, h.remarks].filter(Boolean).join(' - '), location: h.location, time: h.created,
      })),
      raw: data,
    };
  },

  async label(order) {
    const data = await api.label(order.shipping.awb);
    const url = data.data?.label_url;
    if (!url) throw new ApiError(404, 'Shadowfax has no label for this shipment (it is only available before pickup)');
    return url;
  },

  async cancel(order) {
    const data = await api.cancel({ request_id: order.shipping.awb, cancel_remarks: 'Cancelled from CRM' });
    if (data.responseCode && Number(data.responseCode) !== 200) throw new ApiError(400, `Shadowfax: ${data.responseMsg || 'could not cancel'}`);
    return data;
  },

  // Re-attempt = reopen_ndr (Shadowfax takes no date). RTO for a seller pickup is "rts".
  async ndrAction(order, input) {
    if (!['Re-Attempt', 'RTO'].includes(input.action)) throw new ApiError(400, 'Action must be Re-Attempt or RTO');
    const delivery = {};
    if (input.phone) delivery.contact = String(input.phone);
    if (input.address) delivery.customer_address = String(input.address);
    return api.update({
      awb_number: order.shipping.awb,
      status_update: { status: input.action === 'RTO' ? 'rts' : 'reopen_ndr' },
      ...(Object.keys(delivery).length ? { delivery_details: delivery } : {}),
    });
  },
};
