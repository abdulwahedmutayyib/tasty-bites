import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './styles.css';
import './menu-images.css';

const categories = ['All', 'Combos', 'Burgers & Wraps', 'Snacks', 'Drinks'];
const offersFallback = [
  { code: 'TASTY100', description: 'Save ₹100 on orders of ₹499 or more', tone: 'gold' },
  { code: 'BITE20', description: '20% off up to ₹150 on orders of ₹299 or more', tone: 'pink' }
];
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
  const [menu, setMenu] = useState([]), [offers, setOffers] = useState(offersFallback);
  const [category, setCategory] = useState('All'), [search, setSearch] = useState('');
  const [cart, setCart] = useState([]), [drawer, setDrawer] = useState(false), [selected, setSelected] = useState(null);
  const [promo, setPromo] = useState(''), [applied, setApplied] = useState(null), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(''), [name, setName] = useState(''), [phone, setPhone] = useState('');
  const [tracking, setTracking] = useState(null), [slide, setSlide] = useState(0);
  const subtotal = cart.reduce((sum, line) => sum + (line.item.price_cents + line.addons.reduce((n, a) => n + a.price_cents, 0)) * line.quantity, 0);
  const discount = applied ? Math.min(applied.discount_cents, subtotal) : 0;
  const visible = useMemo(() => menu.filter((item) => (category === 'All' || item.category === category) && `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase())), [menu, category, search]);

  useEffect(() => { api('/api/home').then((data) => { setMenu(data.menuItems || []); if (data.offers?.length) setOffers(data.offers.map((o, i) => ({ ...o, tone: i % 2 ? 'pink' : 'gold' }))); }).catch((error) => setNotice(error.message)); }, []);
  useEffect(() => {
    if (!tracking) return;
    const socket = io(apiBase || window.location.origin, { path: '/socket.io', transports: ['websocket', 'polling'] });
    const update = (order) => { if (String(order.id) === String(tracking.id)) setTracking((old) => ({ ...old, status: order.status })); };
    socket.on('order:status', update);
    const timer = window.setInterval(() => api(`/api/orders/${tracking.id}`).then(({ order }) => setTracking((old) => ({ ...old, status: order.status }))).catch(() => {}), 12000);
    return () => { window.clearInterval(timer); socket.disconnect(); };
  }, [tracking?.id]);

  function addToCart(item, addons = []) {
    setCart((old) => [...old, { key: `${Date.now()}-${Math.random()}`, item, addons, quantity: 1 }]);
    setSelected(null); setDrawer(true); setApplied(null);
  }
  function quantity(key, delta) { setCart((old) => old.map((line) => line.key === key ? { ...line, quantity: line.quantity + delta } : line).filter((line) => line.quantity > 0)); setApplied(null); }
  async function applyPromo(code = promo) {
    if (!subtotal) return setNotice('Add something delicious to your cart first.');
    try { const result = await api('/api/offers/apply', { method: 'POST', body: JSON.stringify({ code, subtotal }) }); setApplied(result); setPromo(result.code); setNotice(`${result.code} applied — you save ${money(result.discount_cents)}!`); }
    catch (error) { setApplied(null); setNotice(error.message); }
  }
  async function checkout(event) {
    event.preventDefault(); setBusy(true); setNotice('');
    try {
      const result = await api('/api/orders', { method: 'POST', body: JSON.stringify({ customerName: name, customerPhone: phone, items: cart.map((line) => ({ menuItemId: Number(line.item.id), quantity: line.quantity, addOnIds: line.addons.map((a) => Number(a.id)) })), ...(applied ? { promoCode: applied.code } : {}) }) });
      setTracking(result.order); setCart([]); setApplied(null); setDrawer(false); setNotice('Order placed! We’ll keep you posted.');
    } catch (error) { setNotice(error.message); } finally { setBusy(false); }
  }
  async function copyCode(code) { setPromo(code); if (subtotal) { await applyPromo(code); return; } try { await navigator.clipboard.writeText(code); setNotice(`${code} copied — add something delicious to your cart.`); } catch { setNotice(`${code} ready to apply at checkout.`); } }

  return <>
    <header className="topbar"><a className="brand" href="#home"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>good food, good mood</small></span></a><div className="open-pill"><i /> Open today <span>·</span> 11 am–10 pm</div><button className="cart-top" onClick={() => setDrawer(true)} aria-label="Open cart">🛍️ <span>Cart</span><b>{cart.reduce((n, l) => n + l.quantity, 0)}</b></button></header>
    <main id="home">
      <section className="hero"><div className="hero-copy"><span className="eyebrow">MADE FRESH. SERVED HAPPY.</span><h1>A little joy<br />in <em>every bite.</em></h1><p>Big flavours, fresh ingredients, and the kind of food that makes your day.</p><a className="primary-link" href="#menu">Explore the menu <span>↓</span></a><div className="hero-trust"><span>⭐ 4.8 <small>from 2k+ foodies</small></span><span>🥬 Fresh daily</span><span>⚡ Quick delivery</span></div></div><div className="hero-art"><div className="sunburst"/><div className="food-emoji" aria-label="Burger">🍔</div><div className="floating-chip chip-one">✨ Fresh & happy</div><div className="floating-chip chip-two">Made with love ♡</div></div></section>
      <section className="offers-section"><div className="section-heading"><div><span className="eyebrow">A TREAT FROM US</span><h2>Good things <em>coming your way</em></h2></div><div className="carousel-arrows"><button onClick={() => setSlide((slide + offers.length - 1) % offers.length)} aria-label="Previous offer">←</button><button onClick={() => setSlide((slide + 1) % offers.length)} aria-label="Next offer">→</button></div></div><div className={`offer-card ${offers[slide]?.tone || 'gold'}`} onTouchStart={(event) => { window.offerTouchX = event.touches[0].clientX; }} onTouchEnd={(event) => { const delta = event.changedTouches[0].clientX - (window.offerTouchX || 0); if (Math.abs(delta) > 45) setSlide((slide + (delta < 0 ? 1 : offers.length - 1)) % offers.length); }}><div className="offer-sticker">%</div><div><span className="eyebrow">A LITTLE EXTRA LOVE</span><h3>{offers[slide]?.code || 'TASTY100'}</h3><p>{offers[slide]?.description}</p></div><button onClick={() => copyCode(offers[slide]?.code || 'TASTY100')}>Copy code <span>↗</span></button><div className="offer-dots">{offers.map((offer, i) => <button key={offer.code} aria-label={`Offer ${i + 1}`} className={i === slide ? 'active' : ''} onClick={() => setSlide(i)} />)}</div></div></section>
      <section id="menu" className="menu-section"><div className="section-heading menu-heading"><div><span className="eyebrow">THE GOOD STUFF</span><h2>What sounds <em>good today?</em></h2></div><div className="search"><span>⌕</span><input aria-label="Search menu" placeholder="Find your favourite…" value={search} onChange={(e) => setSearch(e.target.value)} /><kbd>⌘ K</kbd></div></div><div className="filters">{categories.map((item) => <button key={item} className={category === item ? 'selected' : ''} onClick={() => setCategory(item)}>{item}</button>)}</div>
        <div className="menu-grid">{visible.map((item, index) => <article className="dish-card" key={item.id}><div className={`dish-art art-${index % 6}`}><DishImage item={item} fallback={item.category === 'Drinks' ? '🥤' : item.category === 'Snacks' ? '🍟' : item.name.toLowerCase().includes('wrap') ? '🌯' : item.category === 'Combos' ? '🍱' : '🍔'} /><span className={`food-badge ${item.is_vegetarian ? 'veg' : 'nonveg'}`}><i />{item.is_vegetarian ? 'VEG' : 'NON-VEG'}</span><span className="heart">♡</span></div><div className="dish-info"><span className="dish-category">{item.category}</span><h3>{item.name}</h3><p>{item.description}</p><div className="dish-bottom"><b>{money(item.price_cents)}</b><button onClick={() => item.add_ons?.length ? setSelected(item) : addToCart(item)} aria-label={`Add ${item.name} to cart`}>+ <span>Add</span></button></div></div></article>)}</div>
        {!visible.length && <div className="empty-state">Nothing on the menu matches that just yet. Try another search ✨</div>}
      </section>
    </main>
    <footer><a className="brand" href="#home"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>good food, good mood</small></span></a><span>Made fresh with a little extra love ♡</span><span>© 2026 Tasty Bites</span></footer>
    {notice && <div className="toast" role="status"><span>{notice}</span><button onClick={() => setNotice('')} aria-label="Dismiss">×</button></div>}
    {selected && <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && setSelected(null)}><section className="modal"><button className="close" onClick={() => setSelected(null)} aria-label="Close">×</button><span className="eyebrow">MAKE IT YOURS</span><h2>{selected.name}</h2><p>Would you like to add a little something?</p>{selected.add_ons.map((addon) => <label className="addon" key={addon.id}><span><input type="checkbox" value={addon.id} /> {addon.name}</span><b>+ {money(addon.price_cents)}</b></label>)}<button className="primary-button" onClick={() => { const ids = [...document.querySelectorAll('.addon input:checked')].map((el) => Number(el.value)); addToCart(selected, selected.add_ons.filter((a) => ids.includes(Number(a.id)))); }}>Add to cart · {money(selected.price_cents)}</button></section></div>}
    {drawer && <div className="backdrop drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setDrawer(false)}><aside className="cart-drawer"><div className="drawer-head"><div><span className="eyebrow">YOUR ORDER</span><h2>A very good choice.</h2></div><button className="close" onClick={() => setDrawer(false)} aria-label="Close cart">×</button></div>{!cart.length ? <div className="empty-cart"><span>🛍️</span><h3>Your bag’s taking a little nap.</h3><p>Add a favourite and we’ll wake it right up.</p><button className="primary-button" onClick={() => { setDrawer(false); document.getElementById('menu').scrollIntoView({ behavior: 'smooth' }); }}>Explore the menu</button></div> : <><div className="cart-lines">{cart.map((line) => <div className="cart-line" key={line.key}><div><b>{line.item.name}</b><small>{line.addons.map((a) => a.name).join(', ') || 'Freshly made, just for you'}</small><strong>{money((line.item.price_cents + line.addons.reduce((n, a) => n + a.price_cents, 0)) * line.quantity)}</strong></div><div className="stepper"><button onClick={() => quantity(line.key, -1)}>−</button><span>{line.quantity}</span><button onClick={() => quantity(line.key, 1)}>+</button></div></div>)}</div><div className="promo-box"><label htmlFor="promo">Have a little treat code?</label><div><input id="promo" placeholder="Enter promo code" value={promo} onChange={(e) => setPromo(e.target.value.toUpperCase())} /><button onClick={() => applyPromo()}>Apply</button></div></div><form className="checkout" onSubmit={checkout}><label>Your name<input required maxLength="100" value={name} onChange={(e) => setName(e.target.value)} placeholder="What should we call you?" /></label><label>Phone number<input required pattern="\+?[0-9]{8,15}" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="For delivery updates" inputMode="tel" /></label><div className="totals"><span>Subtotal</span><b>{money(subtotal)}</b>{discount > 0 && <><span>Your savings</span><b className="savings">−{money(discount)}</b></>}<strong>Total</strong><strong>{money(subtotal - discount)}</strong></div><button className="primary-button" disabled={busy}>{busy ? 'Placing your order…' : `Place order · ${money(subtotal - discount)}`}</button><small className="secure-note">🔒 Your details are only used for this order.</small></form></>}</aside></div>}
    {tracking && <div className="tracking-card" role="status"><button onClick={() => setTracking(null)} aria-label="Dismiss tracker">×</button><span className="eyebrow">ORDER #{tracking.id}</span><h3>{tracking.status.replaceAll('_', ' ')}</h3><p>Your kitchen is on it. This panel updates live.</p><div className="progress">{['PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].map((s) => <i key={s} className={['PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].indexOf(tracking.status) >= ['PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].indexOf(s) ? 'done' : ''} />)}</div></div>}
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
