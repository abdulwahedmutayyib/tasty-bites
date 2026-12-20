import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './styles.css';
import './menu-images.css';

const apiBase = String(window.TASTY_BITES_CONFIG?.API_BASE_URL || '').replace(/\/$/, '');
const columns = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED'];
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
  const identity = token ? (() => { try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return {}; } })() : {};
  const role = identity.role || '', branchId = identity.branchId;
  const [orders, setOrders] = useState([]), [items, setItems] = useState([]), [tab, setTab] = useState('insights'), [insights, setInsights] = useState(null), [branches, setBranches] = useState([]), [selectedBranch, setSelectedBranch] = useState('all');
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [newItem, setNewItem] = useState({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '' });
  const logout = useCallback(() => { sessionStorage.removeItem('tasty-admin-token'); setToken(''); setOrders([]); setItems([]); setError('Session ended. Sign in again.'); }, []);
  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const [orderData, menuData] = await Promise.all([request('/api/admin/orders', token), request('/api/admin/menu', token)]);
      setOrders(orderData.orders || []); setItems(menuData.menuItems || []); setError('');
      if (role === 'ADMIN') {
        const master = await request('/api/admin/insights/master', token); setBranches(master.byBranch || []);
        setInsights(selectedBranch === 'all' ? master : await request(`/api/admin/branches/${selectedBranch}/insights`, token));
      } else if (role === 'BRANCH_ADMIN' && branchId) setInsights(await request(`/api/admin/branches/${branchId}/insights`, token));
    } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); }
  }, [token, logout, role, branchId, selectedBranch]);
  useEffect(() => { if (!token) return; refresh(); const timer = setInterval(refresh, 15000); const socket = io(apiBase || window.location.origin, { path: '/socket.io' }); socket.on('order:created', refresh); socket.on('order:status', refresh); return () => { clearInterval(timer); socket.disconnect(); }; }, [token, refresh]);

  function login(event) { event.preventDefault(); const value = new FormData(event.currentTarget).get('token').trim(); if (!value) return; sessionStorage.setItem('tasty-admin-token', value); setError(''); setTab('insights'); setToken(value); }
  async function move(order, status) { setLoading(true); try { await request(`/api/admin/orders/${order.id}/status`, token, { method: 'PATCH', body: JSON.stringify({ status }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function saveMenu(event) { event.preventDefault(); setLoading(true); try { await request('/api/admin/menu', token, { method: 'POST', body: JSON.stringify({ name: newItem.name, description: newItem.description, category: newItem.category, priceCents: Math.round(Number(newItem.price) * 100), isVegetarian: newItem.isVegetarian, ...(newItem.imageUrl.trim() ? { imageUrl: newItem.imageUrl.trim() } : {}) }) }); setNewItem({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '' }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function toggle(item) { try { await request(`/api/admin/menu/${item.id}/availability`, token, { method: 'PATCH', body: JSON.stringify({ isAvailable: !item.is_available }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } }
  function updateMenuItem(updated) { setItems((current) => current.map((item) => String(item.id) === String(updated.id) ? updated : item)); }

  if (!token) return <main className="login-shell"><div className="login-card"><div className="brand-mark">tb</div><span className="eyebrow">THE TASTY BITES CREW</span><h1>Kitchen <em>control.</em></h1><p>Sign in with your administrator access token to manage orders and menu availability.</p><form onSubmit={login}><label>Admin bearer token<input name="token" type="password" autoComplete="current-password" required placeholder="Paste your access token" /></label><button className="primary" type="submit">Open kitchen board <span>→</span></button></form>{error && <div className="error" role="alert">{error}</div>}<small>Access is verified securely by the API. No credentials are stored in the page.</small></div></main>;

  return <div className="app-shell">
    <aside className="sidebar"><a className="brand" href="#"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>{role === 'BRANCH_ADMIN' ? `Branch ${branchId}` : 'crew portal'}</small></span></a><div className="side-label">WORKSPACE</div>
      {role === 'ADMIN' && <button className={tab === 'insights' ? 'nav active' : 'nav'} onClick={() => setTab('insights')}>Master Insights</button>}
      {role === 'BRANCH_ADMIN' && <button className={tab === 'insights' ? 'nav active' : 'nav'} onClick={() => setTab('insights')}>Store Insights</button>}
      <button className={tab === 'orders' ? 'nav active' : 'nav'} onClick={() => setTab('orders')}>Kitchen board <b>{orders.length}</b></button><button className={tab === 'menu' ? 'nav active' : 'nav'} onClick={() => setTab('menu')}>Menu manager</button><div className="sidebar-bottom">Kitchen is connected<button onClick={logout}>Sign out</button></div>
    </aside>
    <main className="workspace"><header className="toolbar"><div><span className="eyebrow">GOOD FOOD, GOOD MOOD</span><h1>{tab === 'insights' ? (role === 'ADMIN' ? 'Master Insights (All Stores)' : 'Store Insights') : tab === 'orders' ? 'Kitchen board' : 'Menu manager'}</h1></div><button className="refresh" onClick={refresh}>Refresh</button></header>
      {error && <div className="error banner" role="alert">{error}<button onClick={() => setError('')}>×</button></div>}
      {tab === 'insights' && <section className="menu-table-card"><div className="table-title"><h2>{role === 'ADMIN' ? 'All stores' : 'Your store'}</h2>{role === 'ADMIN' && <label>Branch <select value={selectedBranch} onChange={(event) => setSelectedBranch(event.target.value)}><option value="all">All Stores</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>}</div>{insights && <><div className="summary"><div><span>Revenue</span><b>{money(insights.revenue_cents)}</b></div><div><span>Orders</span><b>{insights.order_count}</b></div><div><span>Average order</span><b>{money(insights.average_order_value_cents)}</b></div></div>{role === 'ADMIN' && selectedBranch === 'all' && <><h2>Store-by-Store Comparison</h2>{insights.byBranch?.map((branch) => <article className="order-card" key={branch.id}><b>{branch.name}</b><p>{branch.order_count} orders · {money(branch.revenue_cents)} revenue · AOV {money(branch.average_order_value_cents)}</p></article>)}</>}<h2>Top items</h2>{insights.topItems?.map((item) => <p key={item.menu_item_id}>{item.name} · {item.quantity}</p>)}<h2>Delivery modes</h2>{insights.deliveryModes?.map((row) => <p key={row.delivery_mode}>{row.delivery_mode}: {row.order_count}</p>)}<h2>Status breakdown</h2>{insights.statusBreakdown?.map((row) => <p key={row.status}>{row.status}: {row.order_count}</p>)}</>}</section>}
      {tab === 'orders' && <section className="menu-table-card"><h2>Orders</h2>{orders.map((order) => { const next = { PENDING_PAYMENT: null, CONFIRMED: 'PREPARING', PREPARING: 'READY_FOR_PICKUP', READY_FOR_PICKUP: 'OUT_FOR_DELIVERY', OUT_FOR_DELIVERY: 'DELIVERED' }[order.status]; return <article className="order-card" key={order.id}><h3>Order #{order.id} · {order.status.replaceAll('_', ' ')}</h3><p>{order.customer_name} · {order.customer_phone}</p><p>{order.delivery_mode || '—'} · {money(order.delivery_fee_cents)} delivery · total {money(order.total_cents)}</p><ul>{order.items?.map((item) => <li key={item.id}>{item.quantity}× {item.name}</li>)}</ul>{next && <button className="advance" disabled={loading} onClick={() => move(order, next)}>Move to {next.replaceAll('_', ' ')} →</button>}</article>; })}</section>}
      {tab === 'menu' && <section className="menu-table-card"><div className="table-title"><h2>Menu Management <span>{items.length}</span></h2><button className="refresh" onClick={refresh}>Refresh</button></div><div className="menu-list">{items.map((item) => <MenuImageEditor key={item.id} item={item} token={token} onUpdated={updateMenuItem} onToggle={toggle} onUnauthorized={logout} />)}</div></section>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
