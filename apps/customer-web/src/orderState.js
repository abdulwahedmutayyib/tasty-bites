export const fulfillmentStatuses = ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export function isConfirmedOrderStatus(status) {
  return fulfillmentStatuses.includes(status);
}

export function keepOrderInCart(status) {
  return status === 'PENDING_PAYMENT';
}

export function promoteConfirmedOrder(orders, order) {
  if (!isConfirmedOrderStatus(order?.status)) return orders;
  const remaining = orders.filter((item) => String(item.id) !== String(order.id));
  return [order, ...remaining];
}

export function fulfillmentProgress(status) {
  return fulfillmentStatuses.indexOf(status);
}
