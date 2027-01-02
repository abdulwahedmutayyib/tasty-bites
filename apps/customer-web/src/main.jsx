import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import { fulfillmentStatuses, fulfillmentProgress, keepOrderInCart, promoteConfirmedOrder } from './orderState';
import './styles.css';
import './menu-images.css';

const categories = ['All', 'Combos', 'Burgers & Wraps', 'Snacks', 'Drinks'];
const offersFallback = [];
const apiBase = String(window.TASTY_BITES_CONFIG?.API_BASE_URL || '').replace(/\/$/, '');
const money = (paise) => `₹${(Number(paise || 0) / 100).toFixed(2)}`;

async function api(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message || 'Something went wrong. Please try again.');
  return body;
}

function DishImage({ item, fallback }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [item.image_url]);
  const imageUrl = item.image_url?.startsWith('/') ? `${apiBase}${item.image_url}` : item.image_url;
  return imageUrl && !failed
    ? <img className="dish-photo" src={imageUrl} alt={item.name} loading="lazy" onError={() => setFailed(true)} />
    : <span className="dish-emoji" aria-hidden="true">{fallback}</span>;
}

function App() {
  const savedDelivery = JSON.parse(localStorage.getItem('tasty-cart-delivery') || '{}');
  const [menu, setMenu] = useState([]), [offers, setOffers] = useState(offersFallback);
  const [category, setCategory] = useState('All'), [search, setSearch] = useState('');
  const [cart, setCart] = useState(() => JSON.parse(localStorage.getItem('tasty-cart') || '[]')), [drawer, setDrawer] = useState(false), [selected, setSelected] = useState(null);
  const [promo, setPromo] = useState(''), [applied, setApplied] = useState(null), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(''), [name, setName] = useState(savedDelivery.name || ''), [phone, setPhone] = useState(savedDelivery.phone || '');
  const [forSomeoneElse, setForSomeoneElse] = useState(Boolean(savedDelivery.forSomeoneElse)), [recipientName, setRecipientName] = useState(savedDelivery.recipientName || ''), [recipientPhone, setRecipientPhone] = useState(savedDelivery.recipientPhone || ''), [locationSource, setLocationSource] = useState(savedDelivery.locationSource || 'MANUAL');
  const [pinPosition, setPinPosition] = useState({ x: 50, y: 50 }), [geocoding, setGeocoding] = useState(false), [addressError, setAddressError] = useState('');
  const [tracking, setTracking] = useState(null), [slide, setSlide] = useState(0);
  const [orders, setOrders] = useState(() => JSON.parse(localStorage.getItem('tasty-orders') || '[]'));
  const [pendingOrder, setPendingOrder] = useState(() => JSON.parse(localStorage.getItem('tasty-pending-order') || 'null'));
  const [showOrders, setShowOrders] = useState(false);
  const [branches, setBranches] = useState([]), [branchId, setBranchId] = useState(''), [dietaryType, setDietaryType] = useState(''),
    [customerLat, setCustomerLat] = useState(savedDelivery.customerLat || ''), [customerLng, setCustomerLng] = useState(savedDelivery.customerLng || ''), [customerAddress, setCustomerAddress] = useState(savedDelivery.customerAddress || ''), [paymentMethod, setPaymentMethod] = useState(savedDelivery.paymentMethod || 'UPI'), [quote, setQuote] = useState(null);
  const subtotal = cart.reduce((sum, line) => sum + (line.item.price_cents + line.addons.reduce((n, a) => n + a.price_cents, 0)) * line.quantity, 0);
  const discount = applied ? Math.min(applied.discount_cents, subtotal) : 0;
  const chosenBranch = branches.find((branch) => String(branch.id) === branchId);
  const previewDistance = quote?.distanceKm ?? null;
  const visible = useMemo(() => menu.filter((item) => (category === 'All' || item.category === category) && `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase())), [menu, category, search]);
  useEffect(() => { localStorage.setItem('tasty-cart', JSON.stringify(cart)); }, [cart]);
  useEffect(() => { localStorage.setItem('tasty-cart-delivery', JSON.stringify({ name, phone, forSomeoneElse, recipientName, recipientPhone, locationSource, customerLat, customerLng, customerAddress, paymentMethod })); }, [name, phone, forSomeoneElse, recipientName, recipientPhone, locationSource, customerLat, customerLng, customerAddress, paymentMethod]);
  useEffect(() => { localStorage.setItem('tasty-orders', JSON.stringify(orders)); }, [orders]);
  useEffect(() => { if (pendingOrder) localStorage.setItem('tasty-pending-order', JSON.stringify(pendingOrder)); else localStorage.removeItem('tasty-pending-order'); }, [pendingOrder]);
  useEffect(() => { if (pendingOrder) { if (!tracking) setTracking(pendingOrder.order); if (pendingOrder.details) { setName(pendingOrder.details.name || ''); setPhone(pendingOrder.details.phone || pendingOrder.customerPhone || ''); setRecipientName(pendingOrder.details.recipientName || ''); setRecipientPhone(pendingOrder.details.recipientPhone || ''); setForSomeoneElse(Boolean(pendingOrder.details.forSomeoneElse)); setLocationSource(pendingOrder.details.locationSource || 'MANUAL'); setCustomerAddress(pendingOrder.details.customerAddress || ''); setCustomerLat(pendingOrder.details.customerLat || ''); setCustomerLng(pendingOrder.details.customerLng || ''); } } }, [pendingOrder]);
  useEffect(() => {
    if (!orders.length) return;
    const refresh = () => Promise.all(orders.map((order) => api(`/api/orders/${order.id}/tracking`).then((data) => ({ ...order, status: data.status, tracking_url: data.trackingUrl, delivery_mode: data.deliveryMode, delivery_fee_cents: data.deliveryFeeCents, extra_ride_fare_cents: data.extraRideFareCents })).catch(() => order))).then(setOrders);
    refresh(); const timer = window.setInterval(refresh, 12000); return () => window.clearInterval(timer);
  }, [orders.length]);

  useEffect(() => {
    let mounted = true;
    const loadBranches = () => api('/api/branches').then((data) => {
      if (!mounted) return;
      const next = data.branches || [];
      setBranches(next);
      setBranchId((current) => current || String(next.find((branch) => branch.is_active)?.id ?? next[0]?.id ?? ''));
    }).catch((error) => { if (mounted) setNotice(error.message); });
    loadBranches();
    const timer = window.setInterval(loadBranches, 15000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);
  useEffect(() => { if (!branchId) return; api(`/api/home?branchId=${branchId}${dietaryType ? `&dietaryType=${dietaryType}` : ''}`).then((data) => { setMenu(data.menuItems || []); setOffers((data.offers || []).map((o, i) => ({ ...o, tone: i % 2 ? 'pink' : 'gold' }))); }).catch((error) => setNotice(error.message)); }, [branchId, dietaryType, chosenBranch?.is_active]);
  useEffect(() => { if (!branchId || customerLat === '' || customerLng === '') { setQuote(null); return; } let current = true; setQuote(null); api(`/api/delivery/quote?branchId=${branchId}&customerLat=${customerLat}&customerLng=${customerLng}`).then((next) => { if (current) setQuote(next); }).catch(() => { if (current) setQuote(null); }); return () => { current = false; }; }, [branchId, customerLat, customerLng]);
  async function geocodeAddress() {
    const address = customerAddress.trim();
    if (address.length < 5) { setAddressError('Enter a complete delivery address before finding it on the map.'); return; }
    setGeocoding(true); setAddressError('');
    try {
      const response = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(address)}`, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('Address lookup is unavailable right now. You can use your current location or choose a point on the map.');
      const results = await response.json();
      if (!results.length) throw new Error('We couldn’t find that address. Check the spelling, try adding your area or city, or choose a point on the map.');
      const lat = Number(results[0].lat), lng = Number(results[0].lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('The address result did not include a usable map point. Try your current location or choose a point on the map.');
      setCustomerLat(lat.toFixed(6)); setCustomerLng(lng.toFixed(6)); setLocationSource('MANUAL'); setAddressError('');
      setNotice('Address located. Delivery estimate updated.');
    } catch (error) { setAddressError(error.message || 'Address lookup failed. Try your current location or choose a point on the map.'); }
    finally { setGeocoding(false); }
  }
  function useLocation() { if (!navigator.geolocation) return setNotice('Location is unavailable. Enter your address and map coordinates manually.'); navigator.geolocation.getCurrentPosition(({ coords }) => { setCustomerLat(String(coords.latitude)); setCustomerLng(String(coords.longitude)); setLocationSource('CURRENT_LOCATION'); setNotice('Live location added. Please confirm your delivery address.'); fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${coords.latitude}&lon=${coords.longitude}`).then((r) => r.json()).then((d) => { if (d.display_name) setCustomerAddress(d.display_name.slice(0, 500)); }).catch(() => {}); }, () => setNotice('Location permission was unavailable. You can enter your delivery details manually.')); }
  function pickMapPoint(event) { const box = event.currentTarget.getBoundingClientRect(); const x = event.detail === 0 ? 50 : Math.max(0, Math.min(100, ((event.clientX - box.left) / box.width) * 100)); const y = event.detail === 0 ? 50 : Math.max(0, Math.min(100, ((event.clientY - box.top) / box.height) * 100)); const lat = Number(chosenBranch?.lat || 0) + (0.5 - y / 100) * 0.06; const lng = Number(chosenBranch?.lng || 0) + (x / 100 - 0.5) * 0.06; setPinPosition({ x, y }); setCustomerLat(lat.toFixed(6)); setCustomerLng(lng.toFixed(6)); setLocationSource('MAP_PICK'); fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`).then((r) => r.json()).then((d) => { if (d.display_name) setCustomerAddress(d.display_name.slice(0, 500)); }).catch(() => {}); }
  useEffect(() => {
    if (!tracking) return;
    const socket = io(apiBase || window.location.origin, { path: '/socket.io', transports: ['websocket', 'polling'] });
    const update = (order) => { if (String(order.id) === String(tracking.id)) { setTracking((old) => ({ ...old, status: order.status })); if (order.status === 'CONFIRMED') { setOrders((old) => promoteConfirmedOrder(old, { ...tracking, status: 'CONFIRMED' })); setPendingOrder(null); setCart([]); } } };
    socket.on('order:status', update);
    const timer = window.setInterval(() => api(`/api/orders/${tracking.id}/tracking`).then((data) => { setTracking((old) => ({ ...old, status: data.status, delivery_mode: data.deliveryMode, delivery_fee_cents: data.deliveryFeeCents, extra_ride_fare_cents: data.extraRideFareCents, tracking_url: data.trackingUrl })); if (!keepOrderInCart(data.status) && data.status !== 'CANCELLED') { setOrders((old) => promoteConfirmedOrder(old, { ...tracking, status: data.status, tracking_url: data.trackingUrl })); setPendingOrder(null); setCart([]); } }).catch(() => {}), 12000);
    return () => { window.clearInterval(timer); socket.disconnect(); };
  }, [tracking?.id]);

  function addToCart(item, addons = []) {
    if (pendingOrder) { setNotice('Finish or verify the pending payment before changing cart items.'); setDrawer(true); return; }
    setCart((old) => [...old, { key: `${Date.now()}-${Math.random()}`, item, addons, quantity: 1 }]);
    setSelected(null); setDrawer(true); setApplied(null);
  }
  function quantity(key, delta) { if (pendingOrder) { setNotice('Finish or verify the pending payment before changing cart items.'); return; } setCart((old) => old.map((line) => line.key === key ? { ...line, quantity: line.quantity + delta } : line).filter((line) => line.quantity > 0)); setApplied(null); }
  async function applyPromo(code = promo) {
    if (!subtotal) return setNotice('Add something delicious to your cart first.');
    try { const result = await api('/api/offers/apply', { method: 'POST', body: JSON.stringify({ code, subtotal }) }); setApplied(result); setPromo(result.code); setNotice(`${result.code} applied — you save ${money(result.discount_cents)}!`); }
    catch (error) { setApplied(null); setNotice(error.message); }
  }
  async function checkout(event) {
    event.preventDefault();
    if (!chosenBranch?.is_active) return setNotice('This store is closed right now. Choose an open store to place your order.');
    setBusy(true); setNotice('');
    try {
      const dropName = forSomeoneElse ? recipientName : name; const dropPhone = forSomeoneElse ? recipientPhone : phone;
      if (!/^\+?[0-9]{8,15}$/.test(dropPhone.trim()) || !dropName.trim()) throw new Error('Add a valid recipient name and phone number.');
      const signature = JSON.stringify({ name, phone, dropName, dropPhone, branchId, customerLat, customerLng, customerAddress, paymentMethod, items: cart.map((line) => [line.item.id, line.quantity, line.addons.map((a) => a.id)]), promo: applied?.code });
      const matchesPending = pendingOrder && pendingOrder.details?.signature === signature;
      const result = matchesPending ? pendingOrder : await api('/api/orders', { method: 'POST', body: JSON.stringify({ customerName: name, customerPhone: phone, recipientName: dropName, recipientPhone: dropPhone, locationSource, branchId: Number(branchId), customerLat: Number(customerLat), customerLng: Number(customerLng), customerAddress, paymentMethod, items: cart.map((line) => ({ menuItemId: Number(line.item.id), quantity: line.quantity, addOnIds: line.addons.map((a) => Number(a.id)) })), ...(applied ? { promoCode: applied.code } : {}), ...(pendingOrder ? { supersedesOrderId: Number(pendingOrder.order.id) } : {}) }) });
      const orderInfo = { ...result.order, distance_km: result.distance_km, delivery_fee_cents: result.delivery_fee_cents, extra_ride_fare_cents: result.extra_ride_fare_cents, delivery_mode: result.delivery_mode, recipient_name: forSomeoneElse ? recipientName : name, recipient_phone: forSomeoneElse ? recipientPhone : phone };
      setTracking(orderInfo); setQuote({ distanceKm: Number(result.distance_km), deliveryFeeCents: result.delivery_fee_cents, baseDeliveryFeeCents: result.base_delivery_fee_cents, extraRideFareCents: result.extra_ride_fare_cents, deliveryMode: result.delivery_mode }); setDrawer(false); setNotice('Payment is pending. Items remain in your cart; retry payment or check Orders after confirmation.');
      setPendingOrder({ ...result, order: orderInfo, customerPhone: phone, details: { name, phone, customerAddress, customerLat, customerLng, signature, recipientName, recipientPhone, forSomeoneElse, locationSource } });
      if (result.payment?.mode === 'razorpay') {
        const loadCheckout = () => new Promise((resolve, reject) => { if (window.Razorpay) return resolve(); const script = document.createElement('script'); script.src = 'https://checkout.razorpay.com/v1/checkout.js'; script.onload = resolve; script.onerror = reject; document.head.appendChild(script); });
        await loadCheckout();
        const checkout = new window.Razorpay({ key: result.payment.keyId, order_id: result.payment.gateway_order_id, amount: result.payment.amount_cents, currency: 'INR', name: 'Tasty Bites', description: 'Online food order', prefill: { name, contact: phone }, notes: { order_id: result.order.id }, handler: async () => { try { const verified = await api('/api/payments/verify', { method: 'POST', body: JSON.stringify({ orderId: String(result.order.id), customerPhone: phone }) }); if (verified.confirmed) { setTracking((old) => ({ ...old, status: verified.status })); setOrders((old) => promoteConfirmedOrder(old, { ...orderInfo, status: verified.status })); setPendingOrder(null); setCart([]); setNotice('Payment verified. Your order is confirmed.'); } else setNotice('Payment is still pending. Your cart is saved; retry or check again shortly.'); } catch { setNotice('Payment is still being verified. Your cart is saved; retry shortly.'); } } });
        checkout.open();
      }
    } catch (error) { setNotice(error.message); } finally { setBusy(false); }
  }
  async function verifyPendingPayment() {
    if (!pendingOrder?.order?.id) return;
    try {
      const result = await api('/api/payments/verify', { method: 'POST', body: JSON.stringify({ orderId: String(pendingOrder.order.id), customerPhone: pendingOrder.customerPhone }) });
      if (!result.confirmed) { setNotice('Payment is still pending. Your items remain saved in Cart.'); return; }
      const confirmed = { ...pendingOrder.order, status: result.status };
      setTracking(confirmed); setOrders((old) => promoteConfirmedOrder(old, confirmed));
      setPendingOrder(null); setCart([]); setNotice('Payment verified. Your order is confirmed.');
    } catch { setNotice('Payment status could not be checked. Your cart is saved; try again shortly.'); }
  }
  async function copyCode(code) { setPromo(code); if (subtotal) { await applyPromo(code); return; } try { await navigator.clipboard.writeText(code); setNotice(`${code} copied — add something delicious to your cart.`); } catch { setNotice(`${code} ready to apply at checkout.`); } }

  return <>
    <header className="topbar"><a className="brand" href="#home"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>good food, good mood</small></span></a><div className={`open-pill ${chosenBranch?.is_active ? '' : 'closed'}`}><i /> {chosenBranch ? (chosenBranch.is_active ? 'Open for orders' : 'Currently closed') : 'Loading stores'}</div><button className="orders-top" onClick={() => setShowOrders(true)}>Orders</button><button className="cart-top" onClick={() => setDrawer(true)} aria-label="Open cart">🛍️ <span>Cart</span><b>{cart.reduce((n, l) => n + l.quantity, 0)}</b></button></header>
    <main id="home">
      <section className="hero"><div className="hero-copy"><span className="eyebrow">MADE FRESH. SERVED HAPPY.</span><h1>A little joy<br />in <em>every bite.</em></h1><p>Big flavours, fresh ingredients, and the kind of food that makes your day.</p><a className="primary-link" href="#menu">Explore the menu <span>↓</span></a><div className="hero-trust"><span>⭐ 4.8 <small>from 2k+ foodies</small></span><span>🥬 Fresh daily</span><span>⚡ Quick delivery</span></div></div><div className="hero-art"><div className="sunburst"/><div className="food-emoji" aria-label="Burger">🍔</div><div className="floating-chip chip-one">✨ Fresh & happy</div><div className="floating-chip chip-two">Made with love ♡</div></div></section>
      <section className="offers-section"><div className="section-heading"><div><span className="eyebrow">A TREAT FROM US</span><h2>Good things <em>coming your way</em></h2></div><div className="carousel-arrows"><button onClick={() => setSlide((slide + offers.length - 1) % offers.length)} aria-label="Previous offer">←</button><button onClick={() => setSlide((slide + 1) % offers.length)} aria-label="Next offer">→</button></div></div><div className={`offer-card ${offers[slide]?.tone || 'gold'}`} onTouchStart={(event) => { window.offerTouchX = event.touches[0].clientX; }} onTouchEnd={(event) => { const delta = event.changedTouches[0].clientX - (window.offerTouchX || 0); if (Math.abs(delta) > 45) setSlide((slide + (delta < 0 ? 1 : offers.length - 1)) % offers.length); }}><div className="offer-sticker">%</div><div><span className="eyebrow">A LITTLE EXTRA LOVE</span><h3>{offers[slide]?.code || 'TASTY100'}</h3><p>{offers[slide]?.description}</p></div><button onClick={() => copyCode(offers[slide]?.code || 'TASTY100')}>Copy code <span>↗</span></button><div className="offer-dots">{offers.map((offer, i) => <button key={offer.code} aria-label={`Offer ${i + 1}`} className={i === slide ? 'active' : ''} onClick={() => setSlide(i)} />)}</div></div></section>
      <section id="menu" className="menu-section"><div className="section-heading menu-heading"><div><span className="eyebrow">THE GOOD STUFF</span><h2>What sounds <em>good today?</em></h2></div><div className="search"><span>⌕</span><input aria-label="Search menu" placeholder="Find your favourite…" value={search} onChange={(e) => setSearch(e.target.value)} /><kbd>⌘ K</kbd></div></div><div className="filters"><label>Store <select value={branchId} onChange={(e) => setBranchId(e.target.value)}>{branches.map((branch) => <option value={branch.id} key={branch.id}>{branch.name}{branch.is_active ? '' : ' (Closed)'}</option>)}</select></label>{[['','All food'],['VEG','🥬 Veg'],['NON_VEG','🍗 Non-Veg']].map(([value,label]) => <button key={value} className={dietaryType === value ? 'selected' : ''} onClick={() => setDietaryType(value)}>{label}</button>)}{categories.map((item) => <button key={item} className={category === item ? 'selected' : ''} onClick={() => setCategory(item)}>{item}</button>)}</div>{chosenBranch && !chosenBranch.is_active && <div className="store-closed-banner" role="status">{chosenBranch.name} is closed right now. Choose an open store to order.</div>}
      <div className="menu-grid">{visible.map((item, index) => <article className="dish-card" key={item.id}><div className={`dish-art art-${index % 6}`}><DishImage item={item} fallback={item.category === 'Drinks' ? '🥤' : item.category === 'Snacks' ? '🍟' : item.name.toLowerCase().includes('wrap') ? '🌯' : item.category === 'Combos' ? '🍱' : '🍔'} /><span className={`food-badge ${item.dietary_type === 'VEG' ? 'veg' : 'nonveg'}`}><i />{item.dietary_type === 'VEG' ? 'VEG' : 'NON-VEG'}</span><span className="heart">♡</span></div><div className="dish-info"><span className="dish-category">{item.category}</span><h3>{item.name}</h3><p>{item.description}</p>{offers.filter((o) => o.menu_item_id == item.id || (!o.menu_item_id && o.category === item.category)).map((offer) => { const off = offer.discount_type === 'PERCENT' ? Math.round(item.price_cents * Number(offer.discount_value) / 100) : Number(offer.discount_value); const discounted = Math.max(0, item.price_cents - Math.min(off, Number(offer.maximum_discount_cents || off))); return <div className="offer-price" key={offer.code}><span className={`offer-badge ${offer.tone}`}>{offer.label || offer.description}</span><del>{money(item.price_cents)}</del><b>{money(discounted)}</b></div>; })}<div className="dish-bottom"><b>{money(item.price_cents)}</b><button disabled={!item.is_available || !chosenBranch?.is_active} onClick={() => item.add_ons?.length ? setSelected(item) : addToCart(item)} aria-label={item.is_available && chosenBranch?.is_active ? `Add ${item.name} to cart` : `${item.name} is out of stock`}>{!chosenBranch?.is_active ? 'Store closed' : item.is_available ? <>+ <span>Add</span></> : 'Sold out'}</button></div></div></article>)}</div>
        {!visible.length && <div className="empty-state">Nothing on the menu matches that just yet. Try another search ✨</div>}
      </section>
    </main>
    <footer><a className="brand" href="#home"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>good food, good mood</small></span></a><span>Made fresh with a little extra love ♡</span><span>© 2026 Tasty Bites</span></footer>
    {notice && <div className="toast" role="status"><span>{notice}</span><button onClick={() => setNotice('')} aria-label="Dismiss">×</button></div>}
    {selected && <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSelected(null)}><section className="modal"><button className="close" onClick={() => setSelected(null)} aria-label="Close">×</button><span className="eyebrow">MAKE IT YOURS</span><h2>{selected.name}</h2><p>Would you like to add a little something?</p>{selected.add_ons.map((addon) => <label className="addon" key={addon.id}><span><input type="checkbox" value={addon.id} /> {addon.name}</span><b>+ {money(addon.price_cents)}</b></label>)}<button className="primary-button" onClick={() => { const ids = [...document.querySelectorAll('.addon input:checked')].map((el) => Number(el.value)); addToCart(selected, selected.add_ons.filter((a) => ids.includes(Number(a.id)))); }}>Add to cart · {money(selected.price_cents)}</button></section></div>}
    {drawer && <div className="backdrop drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setDrawer(false)}><aside className="cart-drawer"><div className="drawer-head"><div><span className="eyebrow">YOUR ORDER</span><h2>A very good choice.</h2></div><button className="close" onClick={() => setDrawer(false)} aria-label="Close cart">×</button></div>{!cart.length ? <div className="empty-cart"><span>🛍️</span><h3>Your bag’s taking a little nap.</h3><p>Add a favourite and we’ll wake it right up.</p><button className="primary-button" onClick={() => { setDrawer(false); document.getElementById('menu').scrollIntoView({ behavior: 'smooth' }); }}>Explore the menu</button></div> : <><div className="cart-lines">{cart.map((line) => <div className="cart-line" key={line.key}><div><b>{line.item.name}</b><small>{line.addons.map((a) => a.name).join(', ') || 'Freshly made, just for you'}</small><strong>{money((line.item.price_cents + line.addons.reduce((n, a) => n + a.price_cents, 0)) * line.quantity)}</strong></div><div className="stepper"><button onClick={() => quantity(line.key, -1)}>−</button><span>{line.quantity}</span><button onClick={() => quantity(line.key, 1)}>+</button></div></div>)}</div><div className="promo-box"><label htmlFor="promo">Have a little treat code?</label><div><input id="promo" placeholder="Enter promo code" value={promo} onChange={(e) => setPromo(e.target.value.toUpperCase())} /><button onClick={() => applyPromo()}>Apply</button></div></div><form className="checkout" onSubmit={checkout}><label>Your name<input required maxLength="100" value={name} onChange={(e) => setName(e.target.value)} placeholder="What should we call you?" /></label><label>Phone number<input required pattern="\+?[0-9]{8,15}" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="For delivery updates" inputMode="tel" /></label><label className="recipient-toggle"><input type="checkbox" checked={forSomeoneElse} onChange={(e) => setForSomeoneElse(e.target.checked)} /> Ordering for someone else</label>{forSomeoneElse && <><label>Recipient name<input required maxLength="100" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} /></label><label>Recipient phone<input required pattern="\+?[0-9]{8,15}" inputMode="tel" value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} /></label>}<button type="button" className="upload-button" onClick={useLocation}>Use current location</button><button type="button" className="map-picker" onClick={pickMapPoint} aria-label="Choose delivery pin on map"><span>Click map to place delivery pin</span><b style={{ left: `${pinPosition.x}%`, top: `${pinPosition.y}%` }}>PIN</b><small>{chosenBranch?.name} - choose a point</small></button><label>Delivery address<input required minLength="5" maxLength="500" value={customerAddress} onChange={(e) => { setCustomerAddress(e.target.value); setLocationSource('MANUAL'); setAddressError(''); }} onBlur={() => { if (customerAddress.trim().length >= 5 && (!customerLat || !customerLng)) geocodeAddress(); }} placeholder="Building, street, area" /></label><button type="button" className="geocode-button" onClick={geocodeAddress} disabled={geocoding}>{geocoding ? 'Finding address?' : 'Find address on map'}</button>{addressError && <p className="address-error" role="alert">{addressError}</p>}<div className="form-row"><label>Latitude<input required type="number" step="any" min="-90" max="90" value={customerLat} onChange={(e) => { setCustomerLat(e.target.value); setLocationSource('MANUAL'); }} /></label><label>Longitude<input required type="number" step="any" min="-180" max="180" value={customerLng} onChange={(e) => { setCustomerLng(e.target.value); setLocationSource('MANUAL'); }} /></label></div>{previewDistance !== null && <p>{quote.deliveryMode === 'FREE_LOCAL' ? 'Delivery included within 2 km' : `Rapido Delivery · ${previewDistance.toFixed(2)} km - Ride fare beyond 2 km ${money(quote.extraRideFareCents)}`}</p>}<label>Online payment<select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}><option value="UPI">UPI</option><option value="CARD">Card</option></select></label><div className="totals"><span>Subtotal</span><b>{money(subtotal)}</b>{discount > 0 && <><span>Your savings</span><b className="savings">−{money(discount)}</b></>}<span>Base delivery</span><b>{quote ? money(quote.baseDeliveryFeeCents) : '—'}</b><span>Ride fare beyond 2 km {previewDistance !== null && previewDistance <= 2 ? '(included within 2 km)' : ''}</span><b>{quote ? money(quote.extraRideFareCents) : '-'}</b><strong>Total estimate</strong><strong>{money(subtotal - discount + ((quote?.baseDeliveryFeeCents || 0) + (quote?.extraRideFareCents || 0)))}</strong></div>{pendingOrder && <p className="pending-payment">Pending Payment · Items saved in Cart. Retry payment to confirm.</p>}<button className="primary-button" disabled={busy || !chosenBranch?.is_active}>{busy ? (pendingOrder ? 'Opening payment…' : 'Creating payment…') : `${pendingOrder ? 'Retry payment' : 'Pay online'} · ${money(subtotal - discount + ((quote?.baseDeliveryFeeCents || 0) + (quote?.extraRideFareCents || 0)))}`}</button><small className="secure-note">🔒 Razorpay payment methods are available at checkout.</small></form></>}</aside></div>}
    {tracking && <div className="tracking-card" role="status"><button onClick={() => setTracking(null)} aria-label="Dismiss tracker">×</button><span className="eyebrow">ORDER #{tracking.id}</span><h3>{tracking.status === 'CONFIRMED' ? 'Confirmed / Ordered' : tracking.status.replaceAll('_', ' ')}</h3>{tracking.status === 'PENDING_PAYMENT' && <><button className="retry-button" onClick={() => { setDrawer(true); setNotice('Your payment is pending. Retry from the saved cart.'); }}>Pending Payment / Retry</button><button className="retry-button" onClick={verifyPendingPayment}>Check payment status</button></>}<p>{tracking.delivery_mode === 'FREE_LOCAL' ? 'Free local delivery' : tracking.delivery_mode === 'RAPIDO' ? `Rapido delivery · ${money(tracking.extra_ride_fare_cents)} fee` : 'Payment is pending.'}</p><p>Deliver to {tracking.recipient_name} - {tracking.recipient_phone}</p><p>Total {money(tracking.total_cents)} - Ride fare beyond 2 km {money(tracking.extra_ride_fare_cents)}</p>{tracking.tracking_url && <a href={tracking.tracking_url} target="_blank" rel="noreferrer">Track your rider</a>}<div className="progress">{fulfillmentStatuses.map((s) => <i title={s.replaceAll('_', ' ')} key={s} className={fulfillmentProgress(tracking.status) >= fulfillmentProgress(s) ? 'done' : ''} />)}</div></div>}
    {showOrders && <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && setShowOrders(false)}><section className="orders-modal"><button className="close" onClick={() => setShowOrders(false)} aria-label="Close orders">×</button><span className="eyebrow">YOUR ORDERS</span><h2>Order tracking</h2>{orders.length ? orders.map((order) => <article className="customer-order" key={order.id}><b>Order #{order.id}</b><strong>{order.status === 'CONFIRMED' ? 'Confirmed / Ordered' : order.status.replaceAll('_', ' ')}</strong><p>{order.delivery_mode === 'RAPIDO' ? `Ride fare beyond 2 km ${money(order.extra_ride_fare_cents)}` : 'Delivery included within 2 km'}</p><div>{fulfillmentStatuses.map((s) => <span className={fulfillmentProgress(order.status) >= fulfillmentProgress(s) ? 'active' : ''} key={s}>{s.replaceAll('_',' ')}</span>)}</div>{order.tracking_url && <a href={order.tracking_url} target="_blank" rel="noreferrer">Track your rider</a>}</article>) : <p>Confirmed orders will appear here. Pending payments stay in your cart.</p>}</section></div>}
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
