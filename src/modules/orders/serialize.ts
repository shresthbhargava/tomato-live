export function orderJson(o: any) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id ?? null,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    cancel_reason: o.cancel_reason ?? null,
    promised_at: o.promised_at,
    timestamps: {
      created_at: o.created_at, paid_at: o.paid_at, accepted_at: o.accepted_at, ready_at: o.ready_at,
      assigned_at: o.assigned_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
    },
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}
