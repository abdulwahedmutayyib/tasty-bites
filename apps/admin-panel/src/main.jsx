import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './styles.css';
import './menu-images.css';

const apiBase = String(window.TASTY_BITES_CONFIG?.API_BASE_URL || '').replace(/\/$/, '');
const columns = ['PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const categories = ['Combos', 'Burgers & Wraps', 'Snacks', 'Drinks'];
const money = (cents) => `₹${(Number(cents || 0) / 100).toFixed(2)}`;

async function request(path, token, options = {}) {
  const isFormData = options.body instanceof FormData;
  const response = await fetch(`${apiBase}${path}`, { ...options, headers: { ...(!isFormData ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error?.message || `Request failed (${response.status}).`); error.status = response.status; throw error; }
  return data;
}

function MenuImageEditor({ item, token, onUpdated, onToggle, onUnauthorized }) {
  const [file, setFile] = useState(null), [preview, setPreview] = useState('');
  const [progress, setProgress] = useState(0), [uploading, setUploading] = useState(false), [feedback, setFeedback] = useState('');
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    if (!file) { setPreview(''); return undefined; }
    const objectUrl = URL.createObjectURL(file);
    setPreview(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  function upload() {
    if (!file) return;
    setUploading(true); setProgress(0); setFeedback('');
    const body = new FormData(); body.append('image', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${apiBase}/api/admin/menu/${item.id}/image`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) setProgress(Math.round((event.loaded / event.total) * 100)); };
    xhr.onload = () => {
      const data = (() => { try { return JSON.parse(xhr.responseText); } catch { return {}; } })();
      if (xhr.status >= 200 && xhr.status < 300) {
        onUpdated(data.menuItem); setFile(null); setImageFailed(false); setProgress(100); setFeedback('Image updated successfully.');
      } else if (xhr.status === 401 || xhr.status === 403) onUnauthorized();
      else setFeedback(data.error?.message || `Upload failed (${xhr.status}).`);
      setUploading(false);
    };
    xhr.onerror = () => { setFeedback('Upload failed. Check the connection and try again.'); setUploading(false); };
    xhr.send(body);
  }

  const source = preview || (!imageFailed ? item.image_url : '');
  const imageSrc = source?.startsWith('/') ? `${apiBase}${source}` : source;
  return <div className="menu-row menu-image-row">
    {imageSrc ? <img className="menu-thumb" src={imageSrc} alt={`${item.name} thumbnail`} onError={() => setImageFailed(true)} /> : <div className="menu-thumb menu-thumb-empty" aria-label="No image">🍽️</div>}
    <div className="menu-name"><b>{item.name}</b><small>{item.category} · {item.is_vegetarian ? 'Vegetarian' : 'Non-vegetarian'}</small></div>
    <strong>{money(item.price_cents)}</strong>
    <button className={item.is_available ? 'stock in' : 'stock out'} onClick={() => onToggle(item)}><i/>{item.is_available ? 'In stock' : 'Sold out'}</button>
    <div className="image-upload-controls">
      <label className="image-picker">Choose image<input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { setFile(event.target.files?.[0] || null); setFeedback(''); setProgress(0); }} /></label>
      <button className="upload-button" disabled={!file || uploading} onClick={upload}>{uploading ? `Uploading ${progress}%` : 'Upload Image'}</button>
      {feedback && <small className={feedback.includes('successfully') ? 'upload-success' : 'upload-error'} role="status">{feedback}</small>}
    </div>
  </div>;
}

function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('tasty-admin-token') || '');
  const [orders, setOrders] = useState([]), [items, setItems] = useState([]), [tab, setTab] = useState('orders');
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [newItem, setNewItem] = useState({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '' });
  const logout = useCallback(() => { sessionStorage.removeItem('tasty-admin-token'); setToken(''); setOrders([]); setItems([]); setError('Session ended. Sign in again.'); }, []);
  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const [orderData, menuData] = await Promise.all([request('/api/admin/orders', token), request('/api/admin/menu', token)]);
      setOrders(orderData.orders || []); setItems(menuData.menuItems || []); setError('');
    } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); }
  }, [token, logout]);
  useEffect(() => { if (!token) return; refresh(); const timer = setInterval(refresh, 15000); const socket = io(apiBase || window.location.origin, { path: '/socket.io' }); socket.on('order:created', refresh); socket.on('order:status', refresh); return () => { clearInterval(timer); socket.disconnect(); }; }, [token, refresh]);

  function login(event) { event.preventDefault(); const value = new FormData(event.currentTarget).get('token').trim(); if (!value) return; sessionStorage.setItem('tasty-admin-token', value); setError(''); setToken(value); }
  async function move(order, status) { setLoading(true); try { await request(`/api/admin/orders/${order.id}/status`, token, { method: 'PATCH', body: JSON.stringify({ status }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function saveMenu(event) { event.preventDefault(); setLoading(true); try { await request('/api/admin/menu', token, { method: 'POST', body: JSON.stringify({ name: newItem.name, description: newItem.description, category: newItem.category, priceCents: Math.round(Number(newItem.price) * 100), isVegetarian: newItem.isVegetarian, ...(newItem.imageUrl.trim() ? { imageUrl: newItem.imageUrl.trim() } : {}) }) }); setNewItem({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '' }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function toggle(item) { try { await request(`/api/admin/menu/${item.id}/availability`, token, { method: 'PATCH', body: JSON.stringify({ isAvailable: !item.is_available }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } }
  function updateMenuItem(updated) { setItems((current) => current.map((item) => String(item.id) === String(updated.id) ? updated : item)); }

  if (!token) return <main className="login-shell"><div className="login-card"><div className="brand-mark">tb</div><span className="eyebrow">THE TASTY BITES CREW</span><h1>Kitchen <em>control.</em></h1><p>Sign in with your administrator access token to manage orders and menu availability.</p><form onSubmit={login}><label>Admin bearer token<input name="token" type="password" autoComplete="current-password" required placeholder="Paste your access token" /></label><button className="primary" type="submit">Open kitchen board <span>→</span></button></form>{error && <div className="error" role="alert">{error}</div>}<small>Access is verified securely by the API. No credentials are stored in the page.</small></div></main>;

  return <div className="app-shell"><aside className="sidebar"><a className="brand" href="#"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>crew portal</small></span></a><div className="side-label">WORKSPACE</div><button className={tab === 'orders' ? 'nav active' : 'nav'} onClick={() => setTab('orders')}><span>▦</span> Kitchen board <b>{orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length}</b></button><button className={tab === 'menu' ? 'nav active' : 'nav'} onClick={() => setTab('menu')}><span>◉</span> Menu manager</button><div className="sidebar-bottom"><span className="crew-dot"/> Kitchen is connected<button onClick={logout}>↪ Sign out</button></div></aside><main className="workspace"><header className="toolbar"><div><span className="eyebrow">GOOD FOOD, GOOD MOOD</span><h1>{tab === 'orders' ? 'Kitchen board' : 'Menu manager'}</h1></div><div className="toolbar-right"><span className="live"><i/> LIVE UPDATES</span><button className="refresh" onClick={refresh} aria-label="Refresh data">↻</button><div className="avatar">TB</div></div></header>{error && <div className="error banner" role="alert">{error}<button onClick={() => setError('')}>×</button></div>}
    {tab === 'orders' ? <><div className="summary"><div><span>Active orders</span><b>{orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length}</b></div><div><span>Placed</span><b>{orders.filter((o) => o.status === 'PLACED').length}</b></div><div><span>Preparing</span><b>{orders.filter((o) => o.status === 'PREPARING').length}</b></div><div><span>On the way</span><b>{orders.filter((o) => o.status === 'OUT_FOR_DELIVERY').length}</b></div></div><div className="board">{columns.map((status, index) => <section className="lane" key={status}><div className="lane-head"><span className={`lane-icon lane-${index}`}>{['✳', '◌', '↗', '✓'][index]}</span><h2>{status.replaceAll('_', ' ')}</h2><b>{orders.filter((o) => o.status === status).length}</b></div><div className="lane-cards">{orders.filter((o) => o.status === status).map((order) => <article className="order-card" key={order.id}><div className="order-top"><b>Order #{order.id}</b><span>{new Date(order.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span></div><h3>{order.customer_name}</h3><a href={`tel:${encodeURIComponent(order.customer_phone)}`}>{order.customer_phone}</a><ul>{order.items?.map((item) => <li key={item.id}><b>{item.quantity}×</b> {item.name}</li>)}</ul><div className="order-total"><span>{order.promo_code ? `Promo ${order.promo_code}` : 'Order total'}</span><b>{money(order.total_cents)}</b></div>{index < 3 && <button className="advance" disabled={loading} onClick={() => move(order, columns[index + 1])}>{['Start preparing', 'Send for delivery', 'Mark delivered'][index]} <span>→</span></button>}</article>)}</div></section>)}</div></> : <div className="menu-manager"><section className="menu-form-card"><div className="eyebrow">GROW THE MENU</div><h2>Add a dish</h2><form onSubmit={saveMenu}><label>Dish name<input required maxLength="100" value={newItem.name} onChange={(e) => setNewItem({ ...newItem, name: e.target.value })} placeholder="e.g. Crispy paneer wrap" /></label><label>Description<textarea maxLength="500" value={newItem.description} onChange={(e) => setNewItem({ ...newItem, description: e.target.value })} placeholder="Tell the food story" /></label><label>Image URL (optional)<input type="url" value={newItem.imageUrl} onChange={(e) => setNewItem({ ...newItem, imageUrl: e.target.value })} placeholder="https://…" /></label><div className="form-row"><label>Category<select value={newItem.category} onChange={(e) => setNewItem({ ...newItem, category: e.target.value })}>{categories.map((c) => <option key={c}>{c}</option>)}</select></label><label>Price (₹)<input required type="number" min="0" max="100000" step="0.01" value={newItem.price} onChange={(e) => setNewItem({ ...newItem, price: e.target.value })} /></label></div><label className="check-label"><input type="checkbox" checked={newItem.isVegetarian} onChange={(e) => setNewItem({ ...newItem, isVegetarian: e.target.checked })} /> Vegetarian</label><button className="primary" disabled={loading}>Add to menu <span>+</span></button></form></section><section className="menu-table-card"><div className="table-title"><div><div className="eyebrow">WHAT'S ON</div><h2>Menu items <span>{items.length}</span></h2></div><button className="refresh" onClick={refresh}>↻</button></div><div className="menu-list">{items.map((item) => <MenuImageEditor key={item.id} item={item} token={token} onUpdated={updateMenuItem} onToggle={toggle} onUnauthorized={logout} />)}</div></section></div>}</main></div>;
}

createRoot(document.getElementById('root')).render(<App />);
