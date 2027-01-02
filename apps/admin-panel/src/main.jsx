import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './styles.css';
import './menu-images.css';

const apiBase = String(window.TASTY_BITES_CONFIG?.API_BASE_URL || '').replace(/\/$/, '');
const columns = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const categories = ['Combos', 'Burgers & Wraps', 'Snacks', 'Drinks'];
const emptyOffer = { code: '', label: '', description: '', discountType: 'PERCENT', discountValue: '10', category: '', branchId: '' };
const money = (cents) => `₹${(Number(cents || 0) / 100).toFixed(2)}`;

async function request(path, token, options = {}) {
  const isFormData = options.body instanceof FormData;
  const response = await fetch(`${apiBase}${path}`, { ...options, headers: { ...(!isFormData ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error?.message || `Request failed (${response.status}).`); error.status = response.status; throw error; }
  return data;
}

function MenuImageEditor({ item, token, onUpdated, onToggle, onSavePrice, onUnauthorized }) {
  const [price, setPrice] = useState((Number(item.price_cents) / 100).toFixed(2));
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
    <div className="menu-name"><b>{item.name}</b><small>{item.category} · {item.is_vegetarian ? 'Vegetarian' : 'Non-vegetarian'} · {item.is_global ? 'Global' : (item.branch_id ? `Branch ${item.branch_id}` : 'Branch-scoped')}</small></div>
    <label className="menu-price-edit">? <input aria-label={`Price for ${item.name}`} type="number" min="0" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></label><button className="upload-button" onClick={() => onSavePrice(item, Math.round(Number(price) * 100))}>Save rate</button>
    <button className={item.is_available ? 'stock in' : 'stock out'} onClick={() => onToggle(item)}><i/>{item.is_available ? 'In stock' : 'Sold out'}</button>
    <div className="image-upload-controls">
      <label className="image-picker">Choose image<input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { setFile(event.target.files?.[0] || null); setFeedback(''); setProgress(0); }} /></label>
      <button className="upload-button" disabled={!file || uploading} onClick={upload}>{uploading ? `Uploading ${progress}%` : 'Upload Image'}</button>
      {feedback && <small className={feedback.includes('successfully') ? 'upload-success' : 'upload-error'} role="status">{feedback}</small>}
    </div>
  </div>;
}

function App() {
  const [newOffer, setNewOffer] = useState(() => ({ ...emptyOffer }));
  const [token, setToken] = useState(() => sessionStorage.getItem('tasty-admin-token') || '');
  const identity = token ? (() => { try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return {}; } })() : {};
  const role = identity.role || '', branchId = identity.branchId;
  const [orders, setOrders] = useState([]), [items, setItems] = useState([]), [tab, setTab] = useState('insights'), [insights, setInsights] = useState(null), [branches, setBranches] = useState([]), [selectedBranch, setSelectedBranch] = useState('all');
  const [error, setError] = useState(''), [offers, setOffers] = useState([]), [loading, setLoading] = useState(false), [refreshing, setRefreshing] = useState(false), [lastUpdated, setLastUpdated] = useState(''), [credentialsBusy, setCredentialsBusy] = useState(false), [newItem, setNewItem] = useState({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '', branchId: '' });
  const logout = useCallback(() => { sessionStorage.removeItem('tasty-admin-token'); setToken(''); setOrders([]); setItems([]); setError('Session ended. Sign in again.'); }, []);
  const refresh = useCallback(async () => {
    if (!token) return;
    setRefreshing(true);
    try {
      const [orderData, menuData, offerData, branchData] = await Promise.all([request('/api/admin/orders', token), request('/api/admin/menu', token), request('/api/admin/offers', token), request('/api/admin/branches', token)]); setOffers(offerData.offers || []); setBranches(branchData.branches || []);
      setOrders(orderData.orders || []); setItems(menuData.menuItems || []); setError('');
      if (role === 'ADMIN') {
        const master = await request('/api/admin/insights/master', token);
        setInsights(selectedBranch === 'all' ? master : await request(`/api/admin/branches/${selectedBranch}/insights`, token));
      } else if (role === 'BRANCH_ADMIN' && branchId) setInsights(await request(`/api/admin/branches/${branchId}/insights`, token));
      setLastUpdated(new Date().toLocaleTimeString());
    } catch (err) { if (err.status === 401) logout(); else setError(err.message); } finally { setRefreshing(false); }
  }, [token, logout, role, branchId, selectedBranch]);
  useEffect(() => { if (!token) return; refresh(); const timer = setInterval(refresh, 15000); const socket = io(apiBase || window.location.origin, { path: '/socket.io' }); socket.on('order:created', refresh); socket.on('order:status', refresh); return () => { clearInterval(timer); socket.disconnect(); }; }, [token, refresh]);

  async function login(event) { event.preventDefault(); const form = new FormData(event.currentTarget); setCredentialsBusy(true); setError(''); try { const data = await request('/api/admin/auth/login', null, { method:'POST', body:JSON.stringify({email:form.get('email'),password:form.get('password')}) }); sessionStorage.setItem('tasty-admin-token', data.token); setTab('insights'); setToken(data.token); } catch (err) { setError(err.message); } finally { setCredentialsBusy(false); } }
  async function move(order, status) { setLoading(true); try { await request(`/api/admin/orders/${order.id}/status`, token, { method: 'PATCH', body: JSON.stringify({ status }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function verifyPayment(order) { setLoading(true); try { const result = await request('/api/payments/verify', null, { method: 'POST', body: JSON.stringify({ orderId: String(order.id), customerPhone: order.customer_phone }) }); setError(result.confirmed ? 'Payment verified; order confirmed.' : 'Payment is still pending at Razorpay.'); await refresh(); } catch (err) { setError(err.message); } finally { setLoading(false); } }
  async function checkDelivery(order) { setLoading(true); try { await request(`/api/admin/orders/${order.id}/delivery/reconcile`, token, { method: 'POST', body: '{}' }); await refresh(); } catch (err) { setError(err.message); } finally { setLoading(false); } }
  async function saveMenu(event) { event.preventDefault(); setLoading(true); try { await request('/api/admin/menu', token, { method: 'POST', body: JSON.stringify({ name: newItem.name, description: newItem.description, category: newItem.category, priceCents: Math.round(Number(newItem.price) * 100), isVegetarian: newItem.isVegetarian, isAvailable: true, ...(newItem.branchId ? { branchId: Number(newItem.branchId) } : {}), ...(newItem.imageUrl.trim() ? { imageUrl: newItem.imageUrl.trim() } : {}) }) }); setNewItem({ name: '', description: '', category: categories[1], price: '', isVegetarian: true, imageUrl: '', branchId: '' }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } finally { setLoading(false); } }
  async function toggle(item) { try { await request(`/api/admin/menu/${item.id}/availability`, token, { method: 'PATCH', body: JSON.stringify({ isAvailable: !item.is_available }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } }
  async function savePrice(item, priceCents) { try { const data = await request(`/api/admin/menu/${item.id}`, token, { method:'PATCH', body:JSON.stringify({ priceCents, ...(role === 'ADMIN' && selectedBranch !== 'all' ? { branchId:Number(selectedBranch) } : {}) }) }); updateMenuItem(data.menuItem); } catch (err) { setError(err.message); } }
  async function createOffer(event) { event.preventDefault(); try { const { category, branchId: offerBranchId, ...draft } = newOffer; await request('/api/admin/offers', token, {method:'POST',body:JSON.stringify({ ...draft, discountValue:Number(draft.discountValue), ...(category ? {category} : {}), ...(role === 'ADMIN' && offerBranchId ? { branchId: Number(offerBranchId) } : {}) })}); setNewOffer({ ...emptyOffer }); await refresh(); } catch(err) {setError(err.message);} }
  async function toggleBranch(branch) { try { await request(`/api/admin/branches/${branch.id}/status`, token, { method: 'PATCH', body: JSON.stringify({ isActive: !branch.is_active }) }); await refresh(); } catch (err) { if (err.status === 401 || err.status === 403) logout(); else setError(err.message); } }
  async function updateOffer(offer, patch) { try { await request(`/api/admin/offers/${offer.id}`,token,{method:'PATCH',body:JSON.stringify(patch)}); await refresh(); } catch(err) {setError(err.message);} }
  function updateMenuItem(updated) { setItems((current) => current.map((item) => String(item.id) === String(updated.id) ? updated : item)); }

  if (!token) return <main className="login-shell"><div className="login-card"><div className="brand-mark">tb</div><span className="eyebrow">THE TASTY BITES CREW</span><h1>Kitchen <em>control.</em></h1><p>Sign in with your administrator email and password.</p><form onSubmit={login}><label>Email<input name="email" type="email" autoComplete="username" required placeholder="you@example.com" /></label><label>Password<input name="password" type="password" autoComplete="current-password" required /></label><button className="primary" disabled={credentialsBusy} type="submit">{credentialsBusy ? 'Signing in?' : 'Open kitchen board'} <span>?</span></button></form>{error && <div className="error" role="alert">{error}</div>}</div></main>;

  return <div className="app-shell">
    <aside className="sidebar"><a className="brand" href="#"><span className="brand-mark">tb</span><span>Tasty <b>Bites</b><small>{role === 'BRANCH_ADMIN' ? `Branch ${branchId}` : 'crew portal'}</small></span></a><div className="side-label">WORKSPACE</div>
      {role === 'ADMIN' && <button className={tab === 'insights' ? 'nav active' : 'nav'} onClick={() => setTab('insights')}>Master Insights</button>}
      {role === 'BRANCH_ADMIN' && <button className={tab === 'insights' ? 'nav active' : 'nav'} onClick={() => setTab('insights')}>Store Insights</button>}
      <button className={tab === 'orders' ? 'nav active' : 'nav'} onClick={() => setTab('orders')}>Kitchen board <b>{orders.length}</b></button><button className={tab === 'menu' ? 'nav active' : 'nav'} onClick={() => setTab('menu')}>Menu manager</button><div className="sidebar-bottom">Kitchen is connected<button onClick={logout}>Sign out</button></div>
    </aside>
    <main className="workspace"><header className="toolbar"><div><span className="eyebrow">GOOD FOOD, GOOD MOOD</span><h1>{tab === 'insights' ? (role === 'ADMIN' ? 'Master Insights (All Stores)' : 'Store Insights') : tab === 'orders' ? 'Kitchen board' : 'Menu manager'}</h1>{lastUpdated && <small>Last updated: {lastUpdated}</small>}</div><button className="refresh" disabled={refreshing} onClick={refresh}>{refreshing ? '? Refreshing?' : 'Refresh'}</button></header>
      {tab === 'insights' && <section className="menu-table-card branch-status-card"><div className="table-title"><h2>Store status</h2><span>{role === 'BRANCH_ADMIN' ? 'Your branch' : 'All branches'}</span></div>{branches.filter((branch) => role !== 'BRANCH_ADMIN' || String(branch.id) === String(branchId)).map((branch) => <article className="order-card branch-status-row" key={branch.id}><div><b>{branch.name}</b><p>{branch.is_active ? 'Open for orders' : 'Closed to orders'}</p></div><button className={branch.is_active ? 'stock in' : 'stock out'} onClick={() => toggleBranch(branch)}>{branch.is_active ? 'Close store' : 'Open store'}</button></article>)}</section>}
      {error && <div className="error banner" role="alert">{error}<button onClick={() => setError('')}>×</button></div>}
      {tab === 'insights' && <section className="menu-table-card"><div className="table-title"><h2>{role === 'ADMIN' ? 'All stores' : 'Your store'}</h2>{role === 'ADMIN' && <label>Branch <select value={selectedBranch} onChange={(event) => setSelectedBranch(event.target.value)}><option value="all">All Stores</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select></label>}</div>{insights && <><div className="summary"><div><span>Revenue</span><b>{money(insights.revenue_cents)}</b></div><div><span>Orders</span><b>{insights.order_count}</b></div><div><span>Average order</span><b>{money(insights.average_order_value_cents)}</b></div></div>{role === 'ADMIN' && selectedBranch === 'all' && <><h2>Store-by-Store Comparison</h2>{insights.byBranch?.map((branch) => <article className="order-card" key={branch.id}><b>{branch.name}</b><p>{branch.order_count} orders · {money(branch.revenue_cents)} revenue · AOV {money(branch.average_order_value_cents)}</p></article>)}</>}<h2>Top items</h2>{insights.topItems?.map((item) => <p key={item.menu_item_id}>{item.name} · {item.quantity}</p>)}<h2>Delivery modes</h2>{insights.deliveryModes?.map((row) => <p key={row.delivery_mode}>{row.delivery_mode}: {row.order_count}</p>)}<h2>Status breakdown</h2>{insights.statusBreakdown?.map((row) => <p key={row.status}>{row.status}: {row.order_count}</p>)}</>}</section>}
      {tab === 'orders' && <section className="menu-table-card"><h2>Orders</h2>{orders.map((order) => { const next = { PENDING_PAYMENT: null, CONFIRMED: 'PREPARING', PREPARING: 'READY_FOR_PICKUP', READY_FOR_PICKUP: 'OUT_FOR_DELIVERY', OUT_FOR_DELIVERY: 'DELIVERED' }[order.status]; return <article className="order-card" key={order.id}><h3>Order #{order.id} · {order.status.replaceAll('_', ' ')}</h3><p>{order.customer_name} · {order.customer_phone}</p><p>{order.delivery_mode === 'FREE_LOCAL' || Number(order.distance_km || 0) <= 2 || order.delivery_provider === 'SELF' ? <>Self-delivery (SELF), {Number(order.distance_km || 0).toFixed(2)} km</> : <>{order.delivery_mode || 'Delivery'}, {Number(order.distance_km || 0).toFixed(2)} km{order.delivery_provider && <>; Provider: {order.delivery_provider}</>}; Ride fare beyond 2 km {money(order.extra_ride_fare_cents)}</>}; total {money(order.total_cents)}</p><p>Recipient: {order.recipient_name} - {order.recipient_phone} - {order.location_source}</p>{order.delivery_mode === 'RAPIDO' && Number(order.distance_km || 0) > 2 && order.attention_required && <p role="alert">Delivery needs manual dispatch attention.</p>}{order.delivery_mode === 'RAPIDO' && Number(order.distance_km || 0) > 2 && order.delivery_attempts?.length > 0 && <p>Dispatch attempts: {order.delivery_attempts.map((attempt) => `${attempt.provider}: ${attempt.status}${attempt.errorMessage ? ` (${attempt.errorMessage})` : ''}`).join('; ')}</p>}<ul>{order.items?.map((item) => <li key={item.id}>{item.quantity}× {item.name}</li>)}</ul>{order.delivery_mode === 'RAPIDO' && Number(order.distance_km || 0) > 2 && order.delivery_provider && order.delivery_provider !== 'SELF' && order.status !== 'DELIVERED' && <button className="advance" disabled={loading} onClick={() => checkDelivery(order)}>Check Delivery Status</button>}{order.status === 'PENDING_PAYMENT' && <button className="advance" disabled={loading} onClick={() => verifyPayment(order)}>Check Razorpay payment</button>}{next && <button className="advance" disabled={loading} onClick={() => move(order, next)}>Move to {next.replaceAll('_', ' ')} →</button>}</article>; })}</section>}
      {tab === 'menu' && <section className="menu-table-card"><div className="table-title"><h2>Menu Management <span>{items.length}</span></h2><button className="refresh" onClick={refresh}>Refresh</button></div><form className="menu-create-form" onSubmit={saveMenu}><h3>Add product</h3><input required placeholder="Product name" value={newItem.name} onChange={e=>setNewItem({...newItem,name:e.target.value})}/><input required type="number" min="0" step="0.01" placeholder="Price" value={newItem.price} onChange={e=>setNewItem({...newItem,price:e.target.value})}/><select value={newItem.category} onChange={e=>setNewItem({...newItem,category:e.target.value})}>{categories.map(c=><option key={c}>{c}</option>)}</select><select value={newItem.isVegetarian?'true':'false'} onChange={e=>setNewItem({...newItem,isVegetarian:e.target.value==='true'})}><option value="true">Vegetarian</option><option value="false">Non-vegetarian</option></select><input placeholder="Description" value={newItem.description} onChange={e=>setNewItem({...newItem,description:e.target.value})}/>{role==='ADMIN' && <select value={newItem.branchId} onChange={e=>setNewItem({...newItem,branchId:e.target.value})}><option value="">All Branches / Global</option>{branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select>}<input placeholder="Image URL (optional)" value={newItem.imageUrl} onChange={e=>setNewItem({...newItem,imageUrl:e.target.value})}/><button className="primary" disabled={loading}>Add product</button></form><div className="menu-list">{items.map((item) => <MenuImageEditor key={item.id} item={item} token={token} onUpdated={updateMenuItem} onToggle={toggle} onSavePrice={savePrice} onUnauthorized={logout} />)}</div><form className="menu-create-form" onSubmit={createOffer}><h3>Create offer</h3><input required placeholder="Code" value={newOffer.code} onChange={e=>setNewOffer({...newOffer,code:e.target.value.toUpperCase()})}/><input required placeholder="Offer label" value={newOffer.label} onChange={e=>setNewOffer({...newOffer,label:e.target.value})}/><input required placeholder="Description" value={newOffer.description} onChange={e=>setNewOffer({...newOffer,description:e.target.value})}/><select value={newOffer.discountType} onChange={e=>setNewOffer({...newOffer,discountType:e.target.value})}><option value="PERCENT">Percent</option><option value="FIXED">Flat paise</option></select><input required type="number" min="1" value={newOffer.discountValue} onChange={e=>setNewOffer({...newOffer,discountValue:e.target.value})}/><select value={newOffer.category} onChange={e=>setNewOffer({...newOffer,category:e.target.value})}><option value="">All products</option>{categories.map(c=><option key={c}>{c}</option>)}</select>{role==="ADMIN" && <select value={newOffer.branchId} onChange={e=>setNewOffer({...newOffer,branchId:e.target.value})}><option value="">All Branches / Global</option>{branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select>}<button className="primary">Create offer</button></form><h3>Offers</h3>{offers.map(o=><article className="order-card" key={o.id}><b>{o.label || o.code}</b><small>{o.branch_id ? `Branch ${o.branch_id}` : "Global"}</small><p>{o.code} ? {o.discount_type==='PERCENT'?`${o.discount_value}% off`:`${money(o.discount_value)} off`} ? {o.description}</p><button className="stock" disabled={role==="BRANCH_ADMIN" && !o.branch_id} onClick={()=>updateOffer(o,{isActive:!o.is_active})}>{o.is_active?'Deactivate':'Activate'}</button></article>)}</section>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
