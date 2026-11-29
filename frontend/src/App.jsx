import { useState, useEffect, useRef, useCallback } from 'react'
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd'
import Auth from './Auth'
import SwipeableItem from './SwipeableItem'
import { apiFetch, authClient } from './authClient'
// 💡 新增引入 socket.io-client
import { io } from 'socket.io-client'
import { Bed, Bookmark, Bot, CalendarDays, Camera, Car, Check, ChevronDown, ChevronUp, CircleHelp, Clock3, Eye, GripVertical, Image as ImageIcon, Link, MapPin, Plane, ReceiptText, ShoppingBag, ShoppingCart, Sparkles, StickyNote, UserMinus, Users, Utensils, Wallet, X } from 'lucide-react'
import './App.css'

function AuthenticatedImage({ imageUrl, token, baseUrl, alt, style }) {
  const [blob, setBlob] = useState(null);
  const requestKey = `${baseUrl}|${imageUrl}|${token}`;

  useEffect(() => {
    if (!imageUrl || !token || !imageUrl.startsWith('/api/uploads/')) return undefined;

    const controller = new AbortController();
    let objectUrl;
    let active = true;
    const requestUrl = `${baseUrl}${imageUrl}`;

    apiFetch(requestUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error('Image request failed'))))
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setBlob({ requestKey, url: objectUrl });
      })
      .catch((error) => {
        if (active && error.name !== 'AbortError') setBlob(null);
      });

    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [baseUrl, imageUrl, requestKey, token]);

  return blob?.requestKey === requestKey ? <img src={blob.url} alt={alt} style={style} /> : null;
}

function LocalImagePreview({ file, alt, style }) {
  const [blob, setBlob] = useState(null);

  useEffect(() => {
    if (!file) return undefined;

    const objectUrl = URL.createObjectURL(file);
    let active = true;
    queueMicrotask(() => {
      if (active) setBlob({ file, url: objectUrl });
    });
    return () => {
      active = false;
      URL.revokeObjectURL(objectUrl);
    };
  }, [file]);

  return blob?.file === file ? <img src={blob.url} alt={alt} style={style} /> : null;
}

function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [authStatus, setAuthStatus] = useState('loading')
  const [authAttempt, setAuthAttempt] = useState(0)
  const [token, setToken] = useState(null)
  const fetch = apiFetch;

  const [trips, setTrips] = useState([])
  const [currentTrip, setCurrentTrip] = useState(null)
  const [editingLobbyTripId, setEditingLobbyTripId] = useState(null)
  const [lobbyEditForm, setLobbyEditForm] = useState({})
  const [newTripForm, setNewTripForm] = useState({ title: '', start_date: '', end_date: '' })
  const [activeTab, setActiveTab] = useState('itinerary')
  const [selectedDay, setSelectedDay] = useState(1)
  const [items, setItems] = useState([])
  const [editingItemId, setEditingItemId] = useState(null)
  const [editItemForm, setEditItemForm] = useState({})
  const [newItemForm, setNewItemForm] = useState({ content: '', start_time: '', map_url: '', memo: '', category: '景點' })
  const [shoppingItems, setShoppingItems] = useState([])
  const [newShopForm, setNewShopForm] = useState({ name: '', location: '', item_image: null })
  const [editingShopId, setEditingShopId] = useState(null)
  const [editShopForm, setEditShopForm] = useState({})

  const [expenses, setExpenses] = useState([])
  const [editingExpenseId, setEditingExpenseId] = useState(null)
  const [editExpenseForm, setEditExpenseForm] = useState({})
  const [newExpense, setNewExpense] = useState({ amount: '', category: '飲食', description: '', day_number: 1, receipt_image: null })
  const [isScanning, setIsScanning] = useState(false)
  const [expenseFilterDay, setExpenseFilterDay] = useState(-1);
  const [expenseSummaryExpanded, setExpenseSummaryExpanded] = useState(false);
  const [receiptModalData, setReceiptModalData] = useState(null);
  const [isReceiptModalForPreview, setIsReceiptModalForPreview] = useState(false);
  const shareDialogRef = useRef(null);
  const receiptDialogRef = useRef(null);
  const [baseCurrency, setBaseCurrency] = useState(() => localStorage.getItem('travelBaseCurrency') || 'JPY');

  const [shareModalOpen, setShareModalOpen] = useState(false);
  const shareModalOpenRef = useRef(shareModalOpen);
  useEffect(() => { shareModalOpenRef.current = shareModalOpen; }, [shareModalOpen]);
  const [shareRole, setShareRole] = useState('viewer');
  const [shareLink, setShareLink] = useState('');
  const [shareMembers, setShareMembers] = useState([]);
  const [shareGenerating, setShareGenerating] = useState(false);
  const shareGeneratingRef = useRef(false);
  const [shareMessage, setShareMessage] = useState('');
  const [isCopied, setIsCopied] = useState(false);

  const [openSwipeId, setOpenSwipeId] = useState(null);
  const [wishlistExpanded, setWishlistExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragActiveRef = useRef(false);

  useEffect(() => {
    const dialog = shareModalOpen ? shareDialogRef.current : receiptModalData ? receiptDialogRef.current : null;
    if (!dialog) return undefined;
    const previous = document.activeElement;
    dialog.focus();
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); if (shareModalOpen) setShareModalOpen(false); else setReceiptModalData(null); }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]')];
      if (!controls.length) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === controls[0] || document.activeElement === dialog)) { event.preventDefault(); controls.at(-1).focus(); }
      else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); if (previous?.isConnected) previous.focus(); };
  }, [shareModalOpen, receiptModalData]);

  // 💡 新增：用來儲存 WebSocket 連線實例的狀態
  const [socket, setSocket] = useState(null);
  const socketRef = useRef(null);
  const subscriptionRef = useRef(null);
  const selectedTripRef = useRef(null);
  const currentTripRef = useRef(currentTrip);
  useEffect(() => { currentTripRef.current = currentTrip; }, [currentTrip]);
  const currentTripId = currentTrip?.id;
  const lifecycleRef = useRef({ session: 0, trip: 0, scan: 0 });
  const capture = (tripScoped = false) => ({ ...lifecycleRef.current, tripScoped, token: authClient.getToken() });
  const isCurrent = (snapshot) => snapshot.session === lifecycleRef.current.session &&
    (!snapshot.tripScoped || snapshot.trip === lifecycleRef.current.trip);
  const guard = (snapshot, callback) => (...args) => {
    if (isCurrent(snapshot)) return callback(...args);
  };
  const invalidateTrip = useCallback(() => {
    lifecycleRef.current.trip++;
    lifecycleRef.current.scan++;
    subscriptionRef.current = null;
    selectedTripRef.current = null;
    setIsScanning(false);
    setReceiptModalData(null);
    setShareLink('');
    setShareModalOpen(false);
    setNewItemForm({ content: '', start_time: '', map_url: '', memo: '', category: '景點' });
    setEditingItemId(null);
    setEditItemForm({});
    setNewShopForm({ name: '', location: '', item_image: null });
    setEditingShopId(null);
    setEditShopForm({});
    setNewExpense({ amount: '', category: '飲食', description: '', day_number: 1, receipt_image: null });
    setEditingExpenseId(null);
    setEditExpenseForm({});
  }, []);
  const invalidateSession = useCallback(() => {
    lifecycleRef.current.session++;
    invalidateTrip();
    setTrips([]);
    setItems([]);
    setExpenses([]);
    setShoppingItems([]);
    setNewTripForm({ title: '', start_date: '', end_date: '' });
    setEditingLobbyTripId(null);
    setLobbyEditForm({});
  }, [invalidateTrip]);
  const [syncStatus, setSyncStatus] = useState('尚未連線');
  const [requestError, setRequestError] = useState('');

  useEffect(() => localStorage.setItem('travelBaseCurrency', baseCurrency), [baseCurrency]);

  const BASE_URL = import.meta.env.VITE_API_URL || '';
  const API_BASE = `${BASE_URL}/api`;

  useEffect(() => {
    try { localStorage.removeItem('travel_token'); } catch { /* storage may be unavailable */ }
    let active = true;
    authClient.refresh().then(value => { if (active) setAuthStatus(value ? 'authenticated' : 'anonymous'); })
      .catch(() => { if (active) setAuthStatus('offline'); });
    return () => { active = false; };
  }, [authAttempt]);

  useEffect(() => authClient.subscribe((event, value, detail) => {
    if (event === 'token') { setToken(value); setIsLoggedIn(true); setAuthStatus('authenticated'); }
    if (event === 'error') setRequestError(detail);
    if (event === 'invalid' || event === 'logout') {
      invalidateSession(); setToken(null); setIsLoggedIn(false); setCurrentTrip(null); setSocket(null); setAuthStatus('anonymous');
      if (event === 'invalid' && detail) setRequestError('登入已失效，請重新登入。');
    }
    if (event === 'external-login') { invalidateSession(); setIsLoggedIn(false); setToken(null); setCurrentTrip(null); setAuthStatus('loading'); setAuthAttempt(value => value + 1); }
  }), [invalidateSession]);

  useEffect(() => {
    const resume = () => {
      if (document.visibilityState !== 'hidden') {
        if (authClient.needsRefresh()) authClient.refresh().catch(() => setSyncStatus('登入狀態暫時無法更新，請稍後重試'));
        else if (authClient.getToken() && socketRef.current && !socketRef.current.connected) socketRef.current.connect();
      }
    };
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);

  // 💡 新增 1：初始化 WebSocket 連線
  useEffect(() => {
    if (!isLoggedIn || !token) return;
    let active = true;
    const newSocket = io(BASE_URL || window.location.origin, {
      path: '/socket.io',
      transports: ['polling', 'websocket'],
      auth: { token },
      reconnection: true
    });
    const onError = (error) => {
      if (socketRef.current !== newSocket || authClient.getToken() !== token) return;
      if (error.message === 'Connection rejected by server') {
        setSyncStatus('即時同步驗證中，正在嘗試恢復');
        authClient.refresh().catch(() => setSyncStatus('即時同步暫時無法連線，請稍後重試'));
      } else {
        setSyncStatus('即時同步連線失敗，正在重試');
      }
    };
    const onReconnectFailed = () => { if (socketRef.current === newSocket && authClient.getToken() === token) setSyncStatus('即時同步無法連線，請重新整理頁面'); };
    const onExpired = () => {
      if (socketRef.current !== newSocket || authClient.getToken() !== token) return;
      authClient.refresh().catch(() => setSyncStatus('即時同步暫時無法更新，請稍後重試'));
    };
    newSocket.on('connect_error', onError);
    newSocket.on('token_expired', onExpired);
    newSocket.io.on('reconnect_failed', onReconnectFailed);
    socketRef.current = newSocket;
    queueMicrotask(() => { if (active && socketRef.current === newSocket) setSocket(newSocket); });

    // 當元件卸載時關閉連線，避免記憶體洩漏
    return () => {
      active = false;
      newSocket.off('connect_error', onError);
      newSocket.off('token_expired', onExpired);
      newSocket.io.off('reconnect_failed', onReconnectFailed);
      newSocket.disconnect();
      if (socketRef.current === newSocket) socketRef.current = null;
    };
  }, [BASE_URL, isLoggedIn, token, invalidateSession]);

  // 💡 新增 2：管理房間加入/離開與監聽推播事件
  useEffect(() => {
    if (socket && currentTripId) {
      let active = true;
      let attempt = 0;
      let permissionAttempt = 0;
      let permissionCheckInFlight = false;
      let permissionCheckPending = false;
      const subscription = { socket, tripId: currentTripId };
      subscriptionRef.current = subscription;
      const refresh = (endpoint, setData) => {
        if (!active || subscriptionRef.current !== subscription || socketRef.current !== socket || authClient.getToken() !== token) return;
        fetch(`${API_BASE}/${endpoint}?trip_id=${currentTripId}`, {
          headers: { Authorization: `Bearer ${token}` }
        }).then(res => res.json()).then(data => {
          if (active && subscriptionRef.current === subscription && socketRef.current === socket && authClient.getToken() === token) {
            setData(Array.isArray(data) ? data : []);
          }
        }).catch(error => { if (active && error.status === 403) checkAccess(); else if (active) setSyncStatus('無法更新旅程資料，請稍後重試'); });
      };
      // 告訴伺服器：我進入這個行程了，請把我加進該行程的廣播房間
      const join = () => {
        if (!active || !socket.connected || socketRef.current !== socket) return;
        const currentAttempt = ++attempt;
        setSyncStatus('正在訂閱即時更新');
        socket.timeout(5000).emit('join_trip', { trip_id: currentTripId }, (error, result) => {
          if (!active || subscriptionRef.current !== subscription || currentAttempt !== attempt || socketRef.current !== socket) {
            const current = subscriptionRef.current;
            if (!error && result?.ok && socket.connected && !(current?.socket === socket && current.tripId === currentTripId)) {
              socket.emit('leave_trip', { trip_id: currentTripId });
            }
            return;
          }
          if (error || !result?.ok) {
            if (result?.error === 'access_denied') { onRevoked({ trip_id: currentTripId }); return; }
            setSyncStatus('即時更新訂閱失敗，請重新選取行程');
            return;
          }
          setSyncStatus('即時更新已連線');
          checkAccess();
          refresh('items', setItems);
          refresh('shopping', setShoppingItems);
          refresh('expenses', setExpenses);
        });
      };
      const onDisconnect = () => { attempt++; setSyncStatus('即時同步已中斷，正在重連'); };
      if (socket.connected) join();
      socket.on('connect', join);
      socket.on('disconnect', onDisconnect);

      // 註冊廣播接收器：收到更新訊號就重新拉取該分頁的最新資料
      const onItinerary = () => refresh('items', setItems);
      const onShopping = () => refresh('shopping', setShoppingItems);
      const onExpenses = () => refresh('expenses', setExpenses);
      function checkAccess() {
        if (permissionCheckInFlight) { permissionCheckPending = true; return; }
        permissionCheckInFlight = true;
        const request = ++permissionAttempt;
        fetch(`${API_BASE}/trips`, { headers: { Authorization: `Bearer ${token}` } }).then(res => res.json()).then(data => {
          if (!active || request !== permissionAttempt || subscriptionRef.current !== subscription || !Array.isArray(data)) return;
          setTrips(data);
          const updated = data.find(trip => trip.id === currentTripId);
          if (updated) {
            if (updated.role === 'viewer') setEditingItemId(null);
            setCurrentTrip(previous => previous?.id === updated.id && previous.role !== updated.role ? { ...previous, role: updated.role } : previous);
          }
          else onRevoked({ trip_id: currentTripId });
        }).catch(() => { if (active) setSyncStatus('無法更新旅程權限，請稍後重試'); }).finally(() => { permissionCheckInFlight = false; if (permissionCheckPending && active) { permissionCheckPending = false; checkAccess(); } });
      }
      const onMembers = () => {
        checkAccess();
        if (shareModalOpenRef.current && (currentTripRef.current?.role === 'owner' || currentTripRef.current?.role === 'editor')) {
          fetch(`${API_BASE}/trips/${currentTripId}/members`, { headers: { Authorization: `Bearer ${token}` } }).then(res => res.json()).then(data => {
            if (active && subscriptionRef.current === subscription) setShareMembers(data.members || []);
          }).catch(() => {});
        }
      };
      function onRevoked(data) {
        if (!active || subscriptionRef.current !== subscription || data?.trip_id !== currentTripId || socketRef.current !== socket) return;
        invalidateTrip();
        subscriptionRef.current = null;
        selectedTripRef.current = null;
        setCurrentTrip(null);
        setItems([]);
        setShoppingItems([]);
        setExpenses([]);
        setSyncStatus('行程權限已失效');
        setRequestError('您已失去此旅程的存取權限。');
        fetch(`${API_BASE}/trips`, { headers: { Authorization: `Bearer ${token}` } })
          .then(res => res.json()).then(data => {
            if (socketRef.current === socket && authClient.getToken() === token) setTrips(Array.isArray(data) ? data : []);
          }).catch(() => setSyncStatus('無法更新旅程清單，請稍後重試'));
      }
      const onResume = () => { if (document.visibilityState !== 'hidden') checkAccess(); };
      window.addEventListener('focus', onResume);
      window.addEventListener('online', onResume);
      window.addEventListener('travel-permission-check', onResume);
      document.addEventListener('visibilitychange', onResume);
      socket.on('itinerary_updated', onItinerary);
      socket.on('shopping_updated', onShopping);
      socket.on('expenses_updated', onExpenses);
      socket.on('access_revoked', onRevoked);
      socket.on('members_updated', onMembers);

      // 清理函數：當退回大廳或切換行程時，離開舊房間並取消監聽
      return () => {
        active = false;
        if (subscriptionRef.current === subscription) subscriptionRef.current = null;
        if (socket.connected) socket.emit('leave_trip', { trip_id: currentTripId });
        socket.off('connect', join);
        socket.off('disconnect', onDisconnect);
        socket.off('itinerary_updated', onItinerary);
        socket.off('shopping_updated', onShopping);
        socket.off('expenses_updated', onExpenses);
        socket.off('access_revoked', onRevoked);
        socket.off('members_updated', onMembers);
        window.removeEventListener('focus', onResume);
        window.removeEventListener('online', onResume);
        window.removeEventListener('travel-permission-check', onResume);
        document.removeEventListener('visibilitychange', onResume);
      };
    }
  }, [socket, currentTripId, token, API_BASE, invalidateTrip, fetch]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tokenFromUrl = params.get('share_token');
    if (tokenFromUrl) {
      sessionStorage.setItem('pending_share_token', tokenFromUrl);
      window.history.replaceState({}, document.title, window.location.pathname);
    }

  }, []);

  const getAuthHeaders = (isFormData = false) => {
    const token = authClient.getToken();
    const headers = { 'Authorization': `Bearer ${token}` };
    if (!isFormData) headers['Content-Type'] = 'application/json';
    return headers;
  };

  const handleLogout = async () => {
    invalidateSession();
    socketRef.current?.disconnect();
    socketRef.current = null;
    selectedTripRef.current = null;
    setSocket(null);
    setToken(null);
    setIsLoggedIn(false);
    setAuthStatus('anonymous');
    setCurrentTrip(null);
    if (!await authClient.logout()) alert('無法確認伺服器已登出，請恢復網路後再次登入並登出。');
  };

  useEffect(() => {
    if (isLoggedIn) {
      const pendingToken = sessionStorage.getItem('pending_share_token');
      if (pendingToken) {
        const snapshot = capture();
        fetch(`${API_BASE}/trips/accept-share`, {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({ share_token: pendingToken })
        })
          .then(res => res.json())
          .then(data => {
            if (snapshot.session !== lifecycleRef.current.session || snapshot.token !== authClient.getToken()) return;
            if (data.error) alert(data.error);
            else alert(`${data.message} 您的權限為：${data.role === 'editor' ? '可編輯' : '僅檢視'}`);

            sessionStorage.removeItem('pending_share_token');
            fetchTrips();
          });
      } else {
        fetchTrips();
      }
    }
  }, [isLoggedIn])

  const fetchTrips = () => { const snapshot = capture(); return fetch(`${API_BASE}/trips`, { headers: getAuthHeaders() }).then(res => res.json()).then(guard(snapshot, data => setTrips(Array.isArray(data) ? data : []))); }
  const selectTrip = (trip) => { invalidateTrip(); selectedTripRef.current = trip.id; setSyncStatus('等待即時同步連線'); setCurrentTrip(trip); setSelectedDay(1); setExpenseFilterDay(-1); setWishlistExpanded(false); fetchItems(trip.id); fetchExpenses(trip.id); fetchShopping(trip.id); }
  const fetchTripData = (endpoint, tripId, setter) => { const snapshot = capture(true); return fetch(`${API_BASE}/${endpoint}?trip_id=${tripId}`, { headers: getAuthHeaders() }).then(res => res.json()).then(guard(snapshot, data => { if (selectedTripRef.current === tripId) setter(Array.isArray(data) ? data : []); })); }
  const fetchItems = (tripId) => fetchTripData('items', tripId, setItems)
  const fetchExpenses = (tripId) => fetchTripData('expenses', tripId, setExpenses)
  const fetchShopping = (tripId) => fetchTripData('shopping', tripId, setShoppingItems)

  const canEdit = currentTrip && (currentTrip.role === 'owner' || currentTrip.role === 'editor');

  const loadMembers = () => {
    const snapshot = capture(true);
    return fetch(`${API_BASE}/trips/${currentTrip.id}/members`, { headers: getAuthHeaders() }).then(res => res.json())
      .then(guard(snapshot, data => { setShareMembers(Array.isArray(data.members) ? data.members : []); }))
      .catch(guard(snapshot, () => setShareMessage('無法載入成員，請稍後重試。')));
  };
  const openShare = () => { setShareRole('viewer'); setShareLink(''); setShareMessage(''); setShareMembers([]); setShareModalOpen(true); loadMembers(); };
  const manageShare = async (path, method, body, confirmation) => {
    if (confirmation && !window.confirm(confirmation)) return;
    const snapshot = capture(true);
    try {
      await fetch(`${API_BASE}/trips/${currentTrip.id}/${path}`, { method, headers: getAuthHeaders(), ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!isCurrent(snapshot)) return;
      setShareLink(''); setShareMessage('操作成功。'); await loadMembers();
    } catch { if (isCurrent(snapshot)) setShareMessage('操作失敗，請稍後重試。'); }
  };

  const handleGenerateShareLink = async () => {
    if (shareGeneratingRef.current) return;
    shareGeneratingRef.current = true;
    setShareGenerating(true);
    setShareLink(''); setShareMessage(''); setIsCopied(false);
    const snapshot = capture(true);
    try {
      const response = await fetch(`${API_BASE}/trips/generate-share`, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ trip_id: currentTrip.id, role: shareRole }) });
      const data = await response.json();
      if (!isCurrent(snapshot)) return;
      const fullUrl = `${window.location.origin}/?share_token=${encodeURIComponent(data.share_token)}`;
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
        await navigator.clipboard.writeText(fullUrl);
        if (isCurrent(snapshot)) { setIsCopied(true); setTimeout(guard(snapshot, () => setIsCopied(false)), 2500); }
      } catch { if (isCurrent(snapshot)) { setShareLink(fullUrl); setShareMessage('無法自動複製，請手動選取並複製連結。'); } }
    } catch { if (isCurrent(snapshot)) setShareMessage('無法產生分享連結，請稍後重試。'); }
    finally { shareGeneratingRef.current = false; setShareGenerating(false); }
  };

  const getTripDays = (start, end) => { const d1 = new Date(start); const d2 = new Date(end); return (Math.ceil(Math.abs(d2 - d1) / (1000 * 60 * 60 * 24)) + 1) || 1 }
  const totalDays = currentTrip ? getTripDays(currentTrip.start_date, currentTrip.end_date) : 1
  const getDisplayDate = (startDate, dayNumber) => { if (!startDate || dayNumber === 0) return ''; const date = new Date(startDate + 'T00:00:00'); date.setDate(date.getDate() + dayNumber - 1); return `${date.getMonth() + 1}/${date.getDate()}`; }

  const handleCreateTrip = (e) => { e.preventDefault(); const snapshot = capture(); fetch(`${API_BASE}/trips`, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(newTripForm) }).then(guard(snapshot, () => { fetchTrips(); setNewTripForm({ title: '', start_date: '', end_date: '' }) })) }
  const startEditingLobbyTrip = (trip, e) => { e.stopPropagation(); setEditingLobbyTripId(trip.id); setLobbyEditForm(trip) }
  const handleUpdateLobbyTrip = (e) => { e.preventDefault(); const snapshot = capture(); fetch(`${API_BASE}/trips/${editingLobbyTripId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(lobbyEditForm) }).then(guard(snapshot, () => { fetchTrips(); setEditingLobbyTripId(null); })) }

  const handleDeleteTrip = (trip, e) => {
    e.stopPropagation();
    const isOwner = trip.role === 'owner';
    const confirmMsg = isOwner ? "確定要徹底刪除整個行程嗎？" : "確定要退出這個共用行程嗎？";
    if (window.confirm(confirmMsg)) {
      const snapshot = capture();
      fetch(`${API_BASE}/trips/${trip.id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => fetchTrips()))
    }
  }

  const handleAddItem = (e) => { e.preventDefault(); if (!newItemForm.content) return; const snapshot = capture(true); const orderIndex = items.filter(i => i.day_number === selectedDay).length; fetch(`${API_BASE}/items`, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ trip_id: currentTrip.id, day_number: selectedDay, order_index: orderIndex, ...newItemForm }) }).then(guard(snapshot, () => { fetchItems(currentTrip.id); setNewItemForm({ content: '', start_time: '', map_url: '', memo: '', category: '景點' }); })).catch(() => { /* apiFetch already reports the failure; keep the form intact. */ }); }
  const saveEditedItem = () => { const snapshot = capture(true); return fetch(`${API_BASE}/items/${editingItemId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(editItemForm) }).then(guard(snapshot, () => { fetchItems(currentTrip.id); setEditingItemId(null) })) }
  const deleteItem = (id) => { if (window.confirm("確定要刪除這個景點嗎？")) { const snapshot = capture(true); fetch(`${API_BASE}/items/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => fetchItems(currentTrip.id))) } }

  const compressImage = (file) => { return new Promise((resolve) => { const reader = new FileReader(); reader.readAsDataURL(file); reader.onload = (event) => { const img = new Image(); img.src = event.target.result; img.onload = () => { const MAX_WIDTH = 800; const ratio = MAX_WIDTH / img.width; const canvas = document.createElement('canvas'); canvas.width = MAX_WIDTH; canvas.height = img.height * ratio; const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, canvas.width, canvas.height); canvas.toBlob((blob) => { resolve(new File([blob], file.name, { type: 'image/jpeg' })); }, 'image/jpeg', 0.7); }; }; }); };

  const handleAddShop = async (e) => { e.preventDefault(); if (!newShopForm.name.trim()) return; const snapshot = capture(true); const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('name', newShopForm.name); formData.append('location', newShopForm.location); if (newShopForm.item_image) { const compressed = await compressImage(newShopForm.item_image); if (!isCurrent(snapshot)) return; formData.append('item_image', compressed); } fetch(`${API_BASE}/shopping`, { method: 'POST', headers: getAuthHeaders(true), body: formData }).then(guard(snapshot, () => { fetchShopping(currentTrip.id); setNewShopForm({ name: '', location: '', item_image: null }); const input = document.getElementById('shop-upload'); if (input) input.value = ''; })).catch(() => { /* apiFetch reports the failure and the form remains available. */ }); }
  const toggleBoughtStatus = (item) => { if (!canEdit) return; const snapshot = capture(true); fetch(`${API_BASE}/shopping/${item.id}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify({ is_bought: !item.is_bought }) }).then(guard(snapshot, () => fetchShopping(currentTrip.id))) }
  const saveEditedShop = () => { const snapshot = capture(true); return fetch(`${API_BASE}/shopping/${editingShopId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(editShopForm) }).then(guard(snapshot, () => { fetchShopping(currentTrip.id); setEditingShopId(null) })) }
  const deleteShopItem = (id) => { if (window.confirm("確定刪除這項物品嗎？")) { const snapshot = capture(true); fetch(`${API_BASE}/shopping/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => fetchShopping(currentTrip.id))) } }

  const handleAIScan = async (e) => { const input = e.target; const file = input.files[0]; if (!file) return; const snapshot = capture(true); const scan = ++lifecycleRef.current.scan; const valid = () => isCurrent(snapshot) && lifecycleRef.current.scan === scan; setIsScanning(true); try { const compressed = await compressImage(file); if (!valid()) return; const formData = new FormData(); formData.append('receipt_image', compressed); const res = await fetch(`${API_BASE}/scan-receipt`, { method: 'POST', headers: getAuthHeaders(true), body: formData }); if (!res.ok) throw new Error("伺服器辨識失敗"); const aiData = await res.json(); if (!valid()) return; let autoDayNumber = newExpense.day_number; if (aiData.date && currentTrip.start_date) { const tripStart = new Date(currentTrip.start_date + 'T00:00:00'); const receiptDate = new Date(aiData.date + 'T00:00:00'); if (!isNaN(receiptDate.getTime())) { const diffTime = receiptDate - tripStart; const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24)) + 1; if (diffDays >= 1 && diffDays <= totalDays) { autoDayNumber = diffDays; } } } setReceiptModalData({ ...aiData, receipt_image: file, autoDayNumber }); setIsReceiptModalForPreview(true); } catch (err) { if (valid()) { console.error(err); alert("Oops! AI 看不懂這張發票，請確認網路或換一張角度重拍。"); } } finally { if (valid()) { setIsScanning(false); input.value = ''; } } }
  const handleConfirmAIExpense = () => { const snapshot = capture(true); const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('amount', receiptModalData.amount); formData.append('currency', baseCurrency); formData.append('category', receiptModalData.category); formData.append('description', JSON.stringify(receiptModalData.receipt_details)); formData.append('day_number', receiptModalData.autoDayNumber); if (receiptModalData.receipt_image) formData.append('receipt_image', receiptModalData.receipt_image); fetch(`${API_BASE}/expenses`, { method: 'POST', headers: getAuthHeaders(true), body: formData }).then(guard(snapshot, () => { fetchExpenses(currentTrip.id); setReceiptModalData(null); })); }
  const handleAddExpense = async (e) => { e.preventDefault(); if (!newExpense.amount) return; const snapshot = capture(true); const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('amount', newExpense.amount); formData.append('currency', baseCurrency); formData.append('category', newExpense.category); formData.append('description', newExpense.description); formData.append('day_number', newExpense.day_number); if (newExpense.receipt_image) { const compressed = await compressImage(newExpense.receipt_image); if (!isCurrent(snapshot)) return; formData.append('receipt_image', compressed); } fetch(`${API_BASE}/expenses`, { method: 'POST', headers: getAuthHeaders(true), body: formData }).then(guard(snapshot, () => { fetchExpenses(currentTrip.id); setNewExpense({ amount: '', category: '飲食', description: '', day_number: newExpense.day_number, receipt_image: null }); const input = document.getElementById('receipt-upload'); if (input) input.value = ''; })) }
  const saveEditedExpense = () => { const snapshot = capture(true); fetch(`${API_BASE}/expenses/${editingExpenseId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(editExpenseForm) }).then(guard(snapshot, () => { fetchExpenses(currentTrip.id); setEditingExpenseId(null); })); }
  const deleteExpense = (id) => { if (window.confirm("確定刪除這筆花費？")) { const snapshot = capture(true); fetch(`${API_BASE}/expenses/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => fetchExpenses(currentTrip.id))) } }

  const onDragEnd = (result) => { if (!canEdit) return; const { source, destination } = result; if (!destination) return; const snapshot = capture(true); const sDay = parseInt(source.droppableId.split('-')[1]); const dDay = parseInt(destination.droppableId.split('-')[1]); const newItems = items.map(item => ({ ...item })); const sItems = newItems.filter(i => i.day_number === sDay).sort((a, b) => a.order_index - b.order_index); const [moved] = sItems.splice(source.index, 1); moved.day_number = dDay; const dItems = sDay === dDay ? sItems : newItems.filter(i => i.day_number === dDay).sort((a, b) => a.order_index - b.order_index); dItems.splice(destination.index, 0, moved); const payload = [...sItems.map((it, idx) => ({ id: it.id, order_index: idx, day_number: sDay })), ...dItems.map((it, idx) => ({ id: it.id, order_index: idx, day_number: dDay }))]; setItems(newItems.map(it => { const up = payload.find(p => p.id === it.id); return up ? { ...it, ...up } : it; })); fetch(`${API_BASE}/items/reorder`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify({ reordered_items: payload }) }).catch(guard(snapshot, () => setItems(items))); }

  const ITEM_CATEGORIES = [{ name: '景點', icon: <Camera aria-hidden="true" />, color: '#3182ce', bg: '#ebf8ff' }, { name: '食物', icon: <Utensils aria-hidden="true" />, color: '#c53030', bg: '#fff5f5' }, { name: '住宿', icon: <Bed aria-hidden="true" />, color: '#805ad5', bg: '#faf5ff' }, { name: '逛街', icon: <ShoppingBag aria-hidden="true" />, color: '#dd6b20', bg: '#fffff0' }, { name: '交通', icon: <Car aria-hidden="true" />, color: '#38a169', bg: '#e6fffa' }, { name: '其他', icon: <CircleHelp aria-hidden="true" />, color: '#718096', bg: '#f7fafc' }];
  const EXPENSE_CATEGORIES = [{ name: '飲食', icon: <Utensils aria-hidden="true" /> }, { name: '交通', icon: <Car aria-hidden="true" /> }, { name: '購物', icon: <ShoppingBag aria-hidden="true" /> }, { name: '住宿', icon: <Bed aria-hidden="true" /> }, { name: '其他', icon: <CircleHelp aria-hidden="true" /> }];
  const CURRENCY_OPTIONS = [{ code: 'JPY', label: 'JPY (日圓)' }, { code: 'CNY', label: 'CNY (人民幣)' }, { code: 'KRW', label: 'KRW (韓元)' }, { code: 'THB', label: 'THB (泰銖)' }, { code: 'USD', label: 'USD (美元)' }, { code: 'EUR', label: 'EUR (歐元)' }, { code: 'VND', label: 'VND (越南盾)' }, { code: 'TWD', label: 'TWD (台幣)' },];
  const receiptCurrency = receiptModalData?.currency || baseCurrency;
  const receiptSymbol = ['JPY', 'CNY'].includes(receiptCurrency) ? `${receiptCurrency} ¥` : `${receiptCurrency} `;

  const filteredExpenses = (Array.isArray(expenses) ? (expenseFilterDay === -1 ? expenses : expenses.filter(exp => exp.day_number === expenseFilterDay)) : []).slice().sort((a, b) => a.day_number - b.day_number || Number(b.id) - Number(a.id));
  const totalTwdExpense = filteredExpenses.reduce((sum, exp) => sum + (Number(exp.twd_amount) || 0), 0);
  const tripTotalTwd = (Array.isArray(expenses) ? expenses : []).reduce((sum, exp) => sum + (Number(exp.twd_amount) || 0), 0);
  const getDailyTotalTwdExpense = (day) => { return Array.isArray(expenses) ? expenses.filter(e => e.day_number === day).reduce((sum, exp) => sum + (Number(exp.twd_amount) || 0), 0) : 0; };

  const totalsByCurrency = filteredExpenses.reduce((acc, exp) => {
    const cur = exp.currency || 'JPY';
    acc[cur] = (acc[cur] || 0) + (Number(exp.amount) || 0);
    return acc;
  }, {});

  const categoryTotals = filteredExpenses.reduce((acc, exp) => {
    const cat = exp.category || '其他';
    const cur = exp.currency || 'JPY';
    acc[cat] = acc[cat] || { twd: 0, currencies: {} };
    acc[cat].currencies[cur] = (acc[cat].currencies[cur] || 0) + (Number(exp.amount) || 0);
    acc[cat].twd += (Number(exp.twd_amount) || 0);
    return acc;
  }, {});

  const getTabStyle = (tabName) => ({ padding: '8px 14px', backgroundColor: activeTab === tabName ? (tabName === 'itinerary' ? '#e6fffa' : tabName === 'shopping' ? '#ebf8ff' : '#fff5f5') : 'transparent', color: activeTab === tabName ? (tabName === 'itinerary' ? '#319795' : tabName === 'shopping' ? '#2b6cb0' : '#e53e3e') : '#718096', border: 'none', borderRadius: '20px', cursor: 'pointer', fontWeight: 600, outline: 'none', fontSize: '16px', transition: 'background 0.2s' });

  const renderSmartDescription = (exp) => {
    const desc = exp.description;
    if (!desc) return <span style={{ color: '#a0aec0', fontWeight: 'normal' }}>無明細</span>;
    try {
      const details = JSON.parse(desc);
      if (details && details.store_name) {
        return (
          <div
            onClick={() => { setReceiptModalData({ receipt_details: details, image_url: exp.image_url, currency: exp.currency }); setIsReceiptModalForPreview(false); }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: '#2b6cb0', backgroundColor: '#ebf8ff', padding: '4px 10px', borderRadius: '8px', border: '1px solid #bee3f8', maxWidth: '100%', boxSizing: 'border-box' }}
            title="點擊查看詳細收據與照片"
          >
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: 600 }}>{details.store_name}</span>
            <span style={{ fontSize: '0.85em', flexShrink: 0, color: '#3182ce' }}>({details.items?.length || 0}項)</span>
          </div>
        );
      }
    } catch {
      // JSON 解析失敗時保留原始文字描述。
    }
    return <span style={{ color: '#2d3748', fontWeight: 600, display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-all' }}>{desc}</span>;
  };

  const renderDayColumn = (day, title = null) => {
    const dayItems = items.filter(item => item.day_number === day).sort((a, b) => a.order_index - b.order_index);
    const isWishlist = day === 0;
    return (
      <div key={`day-container-${day}`} style={{ width: '100%', backgroundColor: isWishlist ? '#ebf8ff' : '#e2e8f0', borderRadius: '16px', padding: isWishlist ? '0' : '15px', boxSizing: 'border-box', marginBottom: isWishlist ? '12px' : '25px' }}>
        {isWishlist ? <button type="button" className="wishlist-toggle" aria-expanded={wishlistExpanded} aria-controls="wishlist-items" disabled={dragActive} onClick={() => { if (!dragActiveRef.current) setWishlistExpanded(value => !value); }}>
          <span><Bookmark aria-hidden="true" /> 願望清單 {dayItems.length}</span>{wishlistExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </button> : <div className="day-section-header">
          <span className="day-section-title" style={{ color: '#4a5568' }}>{title || `Day ${day} (${getDisplayDate(currentTrip.start_date, day)})`}</span>
            <button className="day-section-total" onClick={() => { setActiveTab('expenses'); setExpenseFilterDay(day); }}><Wallet aria-hidden="true" /> {getDailyTotalTwdExpense(day).toLocaleString()} TWD</button>
        </div>}
        <div id={isWishlist ? 'wishlist-items' : undefined} hidden={isWishlist && !wishlistExpanded} className={isWishlist ? 'wishlist-content' : undefined}>
        <Droppable droppableId={`day-${day}`} isDropDisabled={isWishlist && !wishlistExpanded}>
          {(provided, snapshot) => (
            <div {...provided.droppableProps} ref={provided.innerRef} style={{ minHeight: '50px', borderRadius: '12px', transition: 'background-color 0.2s', backgroundColor: snapshot.isDraggingOver ? '#cbd5e0' : 'transparent' }}>
              {dayItems.length === 0 && <div style={{ textAlign: 'center', color: '#a0aec0', padding: isWishlist ? '8px 0' : '20px 0', border: isWishlist ? 'none' : '2px dashed #cbd5e0', borderRadius: '12px', fontSize: '14px', margin: isWishlist ? '0' : '5px 0' }}>{isWishlist ? '願望清單目前沒有項目。' : '還沒排行程喔！'}</div>}
              {dayItems.map((item, index) => {
                const cat = ITEM_CATEGORIES.find(c => c.name === (item.category || '景點')) || ITEM_CATEGORIES[0];
                return (
                  <Draggable key={item.id} draggableId={String(item.id)} index={index} isDragDisabled={!canEdit || editingItemId === item.id}>
                    {(p) => (
                      <div
                        ref={p.innerRef}
                        {...p.draggableProps}
                        style={{
                          ...p.draggableProps.style,
                          transform: p.draggableProps.style?.transform
                            ? p.draggableProps.style.transform.replace(/translate\((.*?),/, 'translate(0px,')
                            : 'none',
                        }}
                      >
                        {editingItemId === item.id && canEdit ? (
                          <div style={{ padding: '16px', margin: '0 0 10px 0', backgroundColor: '#ffffff', borderRadius: '10px', boxShadow: '0 2px 4px rgba(0,0,0,0.05)', borderLeft: `6px solid ${cat.color}`, boxSizing: 'border-box' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                <select value={editItemForm.category || '景點'} onChange={e => setEditItemForm({ ...editItemForm, category: e.target.value })} style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }}>{ITEM_CATEGORIES.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select>
                                <input type="time" value={editItemForm.start_time || ''} onChange={e => setEditItemForm({ ...editItemForm, start_time: e.target.value })} style={{ backgroundColor: '#fff', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                                <input type="text" value={editItemForm.content} onChange={e => setEditItemForm({ ...editItemForm, content: e.target.value })} placeholder="景點名稱" style={{ flex: 1, padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                              </div>
                              <input type="url" value={editItemForm.map_url || ''} onChange={e => setEditItemForm({ ...editItemForm, map_url: e.target.value })} placeholder="Google Map 連結" style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', width: '100%', boxSizing: 'border-box', outline: 'none', fontSize: '16px' }} />
                              <textarea value={editItemForm.memo || ''} onChange={e => setEditItemForm({ ...editItemForm, memo: e.target.value })} placeholder="備註事項" rows="2" style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', width: '100%', boxSizing: 'border-box', resize: 'vertical', outline: 'none', fontSize: '16px' }} />
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                                <button onClick={() => setEditingItemId(null)} style={{ padding: '6px 12px', border: 'none', background: '#e2e8f0', borderRadius: '6px', cursor: 'pointer', outline: 'none', fontSize: '15px' }}>取消</button>
                                <button onClick={saveEditedItem} style={{ padding: '6px 12px', border: 'none', background: '#3182ce', color: '#fff', borderRadius: '6px', cursor: 'pointer', fontWeight: 600, outline: 'none', fontSize: '15px' }}>儲存</button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <SwipeableItem
                            canEdit={canEdit}
                            onEdit={() => { setEditingItemId(item.id); setEditItemForm(item); }}
                            onDelete={() => deleteItem(item.id)}
                            isOpen={openSwipeId === `item-${item.id}`}
                            onOpen={() => setOpenSwipeId(`item-${item.id}`)}
                            onClose={() => setOpenSwipeId(null)}
                          >
                            <div style={{ display: 'flex', alignItems: 'flex-start', padding: '16px', backgroundColor: '#ffffff', borderLeft: `6px solid ${cat.color}`, boxSizing: 'border-box' }}>

                              {canEdit && (
                                <div {...p.dragHandleProps} style={{ padding: '0 12px 0 0', cursor: 'grab', display: 'flex', alignItems: 'center', color: '#cbd5e0', fontSize: '1.2rem', marginTop: '2px' }}>
                                  <GripVertical aria-hidden="true" />
                                </div>
                              )}

                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <span style={{ fontSize: '1.2em', flexShrink: 0 }} title={cat.name}>{cat.icon}</span>
                                  {item.start_time && <span style={{ fontSize: '0.85em', fontWeight: 600, background: '#f0f4f8', color: '#4a5568', padding: '2px 6px', borderRadius: '4px', flexShrink: 0 }}>{item.start_time}</span>}
                                  <strong style={{ fontSize: '1.1em', color: '#2d3748', fontWeight: 600, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word' }}>{item.content}</strong>
                                </div>
                                {item.memo?.trim() && <div className="itinerary-note"><StickyNote aria-hidden="true" /><span>{item.memo}</span></div>}
                              </div>

                              {item.map_url && (
                                <a
                                  href={item.map_url}
                                  aria-label={`開啟 ${item.content} 的地圖`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onTouchStart={(e) => e.stopPropagation()}
                                  style={{ textDecoration: 'none', fontSize: '1.1rem', marginLeft: '12px', backgroundColor: '#ebf8ff', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', width: '36px', height: '36px', flexShrink: 0, boxShadow: '0 1px 3px rgba(0,0,0,0.1)' }}
                                >
                                  <MapPin aria-hidden="true" />
                                </a>
                              )}

                            </div>
                          </SwipeableItem>
                        )}
                      </div>
                    )}
                  </Draggable>
                )
              })}
              {provided.placeholder}
            </div>
          )}
        </Droppable>
        </div>
      </div>
    )
  }

  if (authStatus === 'loading') return <div role="status">正在確認登入狀態…</div>;
  if (authStatus === 'offline') return <div role="alert"><p>暫時無法確認登入狀態，請檢查網路後重試；若瀏覽器不支援跨分頁鎖，請重新登入。</p><button onClick={() => { setAuthStatus('loading'); setAuthAttempt(value => value + 1); }}>重試</button><button onClick={() => setAuthStatus('anonymous')}>前往登入</button></div>;
  if (!isLoggedIn) {
    return <>{requestError && <div role="alert">{requestError} <button type="button" onClick={() => setRequestError('')}>關閉</button></div>}<Auth onLoginSuccess={() => { invalidateSession(); setRequestError(''); setToken(authClient.getToken()); setIsLoggedIn(true); setAuthStatus('authenticated'); }} /></>;
  }

  if (!currentTrip) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f0f4f8', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', fontFamily: '"Segoe UI", sans-serif' }}>
        <div style={{ width: '100%', maxWidth: '600px', backgroundColor: '#ffffff', padding: '30px', borderRadius: '16px', boxShadow: '0 10px 30px rgba(0,0,0,0.05)', boxSizing: 'border-box' }}>

          {requestError && <div role="alert">{requestError} <button type="button" onClick={() => setRequestError('')}>關閉</button></div>}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '30px' }}>
            <h1 style={{ margin: 0, color: '#1a365d', fontSize: '1.8em', fontWeight: 600 }}><Plane aria-hidden="true" /> 旅遊大廳</h1>
            <button onClick={handleLogout} style={{ padding: '8px 16px', backgroundColor: '#f56565', color: 'white', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: 600, fontSize: '15px' }}>登出</button>
          </div>

          <div style={{ backgroundColor: '#f8fafc', padding: '20px', borderRadius: '12px', marginBottom: '30px', border: '1px solid #e2e8f0', boxSizing: 'border-box' }}>
            <h3 style={{ marginTop: 0, color: '#2b6cb0', fontWeight: 600 }}>建立新行程</h3>
            <form onSubmit={handleCreateTrip} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
              <input type="text" placeholder="旅行名字" value={newTripForm.title} onChange={e => setNewTripForm({ ...newTripForm, title: e.target.value })} required style={{ padding: '12px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box', width: '100%' }} />

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '15px', color: '#4a5568', width: '70px', fontWeight: 600 }}>出發日期</span>
                <input type="date" value={newTripForm.start_date} onChange={e => setNewTripForm({ ...newTripForm, start_date: e.target.value })} required style={{ backgroundColor: '#fff', padding: '12px', flex: 1, borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '15px', color: '#4a5568', width: '70px', fontWeight: 600 }}>返回日期</span>
                <input type="date" value={newTripForm.end_date} onChange={e => setNewTripForm({ ...newTripForm, end_date: e.target.value })} required style={{ backgroundColor: '#fff', padding: '12px', flex: 1, borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
              </div>

              <button type="submit" style={{ padding: '12px', backgroundColor: '#3182ce', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 600, fontSize: '16px', boxSizing: 'border-box', width: '100%', marginTop: '5px' }}>新增行程</button>
            </form>
          </div>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {trips.map(trip => (
              <li key={trip.id} style={{ marginBottom: '15px' }}>
                {editingLobbyTripId === trip.id ? (
                  <div style={{ backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '20px', boxSizing: 'border-box' }}>
                    <form onSubmit={handleUpdateLobbyTrip} style={{ display: 'flex', flexDirection: 'column', gap: '12px', width: '100%' }}>
                      <input type="text" placeholder="旅行名字" value={lobbyEditForm.title} onChange={e => setLobbyEditForm({ ...lobbyEditForm, title: e.target.value })} required style={{ padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />

                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{ fontSize: '14px', color: '#718096', width: '65px', flexShrink: 0 }}>出發時間</span>
                        <input type="date" value={lobbyEditForm.start_date} onChange={e => setLobbyEditForm({ ...lobbyEditForm, start_date: e.target.value })} required style={{ flex: 1, padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box', backgroundColor: '#fff' }} />
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{ fontSize: '14px', color: '#718096', width: '65px', flexShrink: 0 }}>回來時間</span>
                        <input type="date" value={lobbyEditForm.end_date} onChange={e => setLobbyEditForm({ ...lobbyEditForm, end_date: e.target.value })} required style={{ flex: 1, padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box', backgroundColor: '#fff' }} />
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '4px' }}>
                        <button type="button" onClick={() => setEditingLobbyTripId(null)} style={{ padding: '8px 16px', border: 'none', background: '#e2e8f0', borderRadius: '6px', cursor: 'pointer', outline: 'none', fontSize: '15px', fontWeight: 600, color: '#4a5568' }}>取消</button>
                        <button type="submit" style={{ padding: '8px 16px', border: 'none', background: '#3182ce', color: '#fff', borderRadius: '6px', cursor: 'pointer', fontWeight: 600, outline: 'none', fontSize: '15px' }}>儲存</button>
                      </div>
                    </form>
                  </div>
                ) : (
                  <SwipeableItem
                    canEdit={true}
                    showEdit={trip.role === 'owner'}
                    deleteLabel={trip.role === 'owner' ? '刪除行程' : '退出行程'}
                    onEdit={() => startEditingLobbyTrip(trip, { stopPropagation: () => { } })}
                    onDelete={() => handleDeleteTrip(trip, { stopPropagation: () => { } })}
                    isOpen={openSwipeId === `lobby-${trip.id}`}
                    onOpen={() => setOpenSwipeId(`lobby-${trip.id}`)}
                    onClose={() => setOpenSwipeId(null)}
                  >
                    <div
                      onClick={() => selectTrip(trip)}
                      style={{ backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRight: 'none', padding: '20px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', boxSizing: 'border-box', width: '100%' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                        <strong style={{ fontSize: '1.3em', color: '#2d3748' }}>{trip.role !== 'owner' && trip.title.startsWith('👥 ') ? trip.title.slice('👥 '.length) : trip.title}</strong>
                        {trip.role !== 'owner' && <Users aria-hidden="true" />}
                        {trip.role === 'editor' && <span style={{ fontSize: '0.75em', backgroundColor: '#ebf8ff', color: '#3182ce', padding: '2px 6px', borderRadius: '4px' }}>可編輯</span>}
                        {trip.role === 'viewer' && <span style={{ fontSize: '0.75em', backgroundColor: '#edf2f7', color: '#718096', padding: '2px 6px', borderRadius: '4px' }}>僅檢視</span>}
                      </div>
                      <small style={{ color: '#718096', fontSize: '0.95em' }}><CalendarDays aria-hidden="true" /> {trip.start_date} ~ {trip.end_date}</small>
                    </div>
                  </SwipeableItem>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
    )
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f0f4f8', fontFamily: '"Segoe UI", sans-serif', position: 'relative' }}>

      {requestError && <div role="alert">{requestError} <button type="button" onClick={() => setRequestError('')}>關閉</button></div>}

      {/* 分享專屬彈窗 */}
      {shareModalOpen && (
        <div className="dialog-backdrop" style={{ backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 2000 }}>
          <div ref={shareDialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="分享與成員管理" className="dialog-panel" style={{ backgroundColor: '#fff', padding: '24px', borderRadius: '16px', width: '90%', maxWidth: '480px', boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
            <div className="share-dialog-heading"><h3><Link aria-hidden="true" /> 分享與成員管理</h3><button type="button" aria-label="關閉分享視窗" onClick={() => { setShareModalOpen(false); setShareLink(''); }}><X aria-hidden="true" /></button></div>

            <div style={{ display: 'flex', gap: '15px', margin: '10px 0' }}>
              <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer' }}>
                <input type="radio" value="viewer" checked={shareRole === 'viewer'} onChange={() => setShareRole('viewer')} style={{ marginRight: '5px' }} />
                僅檢視
              </label>
              {currentTrip.role === 'owner' && <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer' }}>
                <input type="radio" value="editor" checked={shareRole === 'editor'} onChange={() => setShareRole('editor')} style={{ marginRight: '5px' }} />
                可編輯
              </label>}
            </div>

            <button disabled={shareGenerating} onClick={handleGenerateShareLink} style={{ width: '100%', padding: '12px', backgroundColor: '#3182ce', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}>
              {shareGenerating ? '正在產生連結…' : '產生並複製連結'}
            </button>
            {isCopied && <p role="status">已複製分享連結</p>}

            {shareLink && (
              <input aria-label="手動複製分享連結" type="text" value={shareLink} readOnly onFocus={e => e.target.select()} style={{ width: '100%', marginTop: '8px', padding: '10px', boxSizing: 'border-box' }} />
            )}

            <hr className="share-divider" /><h4 style={{ margin: '10px 0' }}>旅程成員</h4>
            {shareMessage && <p role="status">{shareMessage}</p>}
            {shareMembers.map(member => <div key={member.id} className="share-member-row">
              <span title={member.email}>{member.email}</span>
              {member.role === 'owner' && <small>擁有者</small>}
              {currentTrip.role === 'owner' && member.role !== 'owner' && <select aria-label={`修改 ${member.email} 的角色`} value={member.role} onChange={e => { const next = e.target.value; manageShare(`members/${member.id}`, 'PATCH', { role: next }, `確定變更 ${member.email} 的權限？現有邀請將失效。`); }}><option value="viewer">僅檢視</option><option value="editor">可編輯</option></select>}
              {currentTrip.role === 'editor' && member.role !== 'owner' && <small>{member.role === 'editor' ? '可編輯' : '僅檢視'}</small>}
              {member.role !== 'owner' && (currentTrip.role === 'owner' || (currentTrip.role === 'editor' && member.role === 'viewer')) && <button type="button" aria-label={`移除 ${member.email}`} onClick={() => manageShare(`members/${member.id}`, 'DELETE', null, `確定移除 ${member.email}？現有邀請將失效。`)}><UserMinus aria-hidden="true" /></button>}
            </div>)}
          </div>
        </div>
      )}

      {/* 收據說明彈窗 */}
      {receiptModalData && (
        <div className="dialog-backdrop" style={{ backgroundColor: 'rgba(0,0,0,0.75)', zIndex: 1000 }}>
          <div ref={receiptDialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="收據內容" className="dialog-panel" style={{ backgroundColor: '#ffffff', width: '100%', maxWidth: '400px', borderRadius: '16px', overflow: 'hidden', boxShadow: '0 20px 40px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', position: 'relative' }}>
            {(receiptModalData.receipt_image || receiptModalData.image_url) && (
              <div style={{ width: '100%', height: '35vh', backgroundColor: '#e2e8f0', display: 'flex', justifyContent: 'center', alignItems: 'center', position: 'relative' }}>
                {receiptModalData.receipt_image ? (
                  <LocalImagePreview file={receiptModalData.receipt_image} alt="Receipt" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                ) : (
                  <AuthenticatedImage imageUrl={receiptModalData.image_url} token={token} baseUrl={BASE_URL} alt="Receipt" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                )}
                <button aria-label="關閉收據" onClick={() => setReceiptModalData(null)} style={{ position: 'absolute', top: '12px', left: '12px', background: 'rgba(0,0,0,0.5)', border: 'none', color: 'white', width: '44px', height: '44px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', outline: 'none', fontSize: '14px', zIndex: 2 }}><X aria-hidden="true" /></button>
              </div>
            )}
            <div style={{ backgroundColor: '#48bb78', color: 'white', padding: '15px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '1.2em', fontWeight: 600 }}>{isReceiptModalForPreview ? '確認收據內容' : '收據說明'}</h3>
              {!receiptModalData.receipt_image && !receiptModalData.image_url && (
                <button aria-label="關閉收據" onClick={() => setReceiptModalData(null)} style={{ background: 'rgba(255,255,255,0.2)', border: 'none', color: 'white', width: '44px', height: '44px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', outline: 'none' }}><X aria-hidden="true" /></button>
              )}
            </div>
            <div style={{ padding: '20px', overflowY: 'auto', flex: 1 }}>
              {receiptModalData.receipt_details ? (
                <>
                  <div style={{ marginBottom: '15px', color: '#2f855a', fontWeight: 600, fontSize: '1.1em', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{receiptModalData.receipt_details.store_name}</span>
                    {isReceiptModalForPreview && receiptModalData.autoDayNumber && (
                      <span style={{ fontSize: '0.75em', backgroundColor: '#e6fffa', padding: '4px 8px', borderRadius: '8px', color: '#2c7a7b', border: '1px solid #b2f5ea', display: 'flex', alignItems: 'center' }}>
                        <CalendarDays aria-hidden="true" /> 自動歸入 Day {receiptModalData.autoDayNumber}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '20px' }}>
                    {receiptModalData.receipt_details.items?.map((item, idx) => (
                      <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', fontSize: '1em', color: '#2d3748' }}>
                        <span style={{ flex: 1, paddingRight: '15px', lineHeight: '1.3' }}>{item.name}</span>
                        <span style={{ width: '30px', textAlign: 'center', color: '#718096' }}>{item.qty}</span>
                        <span style={{ width: '70px', textAlign: 'right', fontWeight: 500 }}>{receiptSymbol}{item.price?.toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                  <hr style={{ border: 'none', borderTop: '2px dashed #cbd5e0', margin: '15px 0' }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#4a5568', marginBottom: '8px' }}>
                    <span>小計</span><span>{receiptSymbol}{receiptModalData.receipt_details.subtotal?.toLocaleString()}</span>
                  </div>
                  {receiptModalData.receipt_details.discount !== 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#e53e3e', marginBottom: '8px' }}>
                      <span>優惠折扣</span><span>{receiptSymbol}{receiptModalData.receipt_details.discount?.toLocaleString()}</span>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '15px', paddingTop: '15px', borderTop: '2px solid #e2e8f0' }}>
                    <span style={{ fontSize: '1.3em', fontWeight: 600, color: '#2d3748' }}>合計</span>
                    <span style={{ fontSize: '1.6em', fontWeight: 700, color: '#2d3748' }}>{receiptSymbol}{receiptModalData.receipt_details.total?.toLocaleString()}</span>
                  </div>
                </>
              ) : (
                <div style={{ color: '#4a5568', whiteSpace: 'pre-wrap', lineHeight: '1.5' }}>{receiptModalData.description}</div>
              )}
            </div>
            {isReceiptModalForPreview && (
              <div style={{ padding: '15px 20px', backgroundColor: '#f8fafc', borderTop: '1px solid #e2e8f0', display: 'flex', gap: '10px' }}>
                <button onClick={() => setReceiptModalData(null)} style={{ flex: 1, padding: '12px', background: '#e2e8f0', border: 'none', borderRadius: '8px', cursor: 'pointer', color: '#4a5568', fontWeight: 600, fontSize: '16px' }}>重拍 / 取消</button>
                <button onClick={handleConfirmAIExpense} style={{ flex: 2, padding: '12px', background: '#48bb78', border: 'none', borderRadius: '8px', cursor: 'pointer', color: 'white', fontWeight: 600, fontSize: '16px' }}><Check aria-hidden="true" /> 確認並加入</button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 頂部導覽列 */}
      <div style={{ backgroundColor: '#ffffff', padding: '15px 20px', boxShadow: '0 2px 15px rgba(0,0,0,0.05)', position: 'sticky', top: 0, zIndex: 10, boxSizing: 'border-box' }}>
        <div style={{ maxWidth: '800px', margin: '0 auto' }}>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '15px' }}>
            <div style={{ flex: 1, display: 'flex', justifyContent: 'flex-start' }}>
              <button onClick={() => { invalidateTrip(); setCurrentTrip(null); }} style={{ padding: '8px 16px', border: '1px solid #e2e8f0', borderRadius: '8px', backgroundColor: '#f8fafc', fontWeight: 600, cursor: 'pointer', outline: 'none', color: '#4a5568', fontSize: '15px', transition: 'all 0.2s' }}>大廳</button>
            </div>
            <div style={{ flex: 2, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px' }}>
              <h1 style={{ margin: 0, color: '#1a365d', fontSize: '1.4em', fontWeight: 700, textAlign: 'center' }}>{currentTrip.role !== 'owner' && <Users aria-hidden="true" />} {currentTrip.role !== 'owner' && currentTrip.title.startsWith('👥 ') ? currentTrip.title.slice('👥 '.length) : currentTrip.title}</h1>
              {!canEdit && (
                <span style={{ padding: '4px 8px', backgroundColor: '#edf2f7', color: '#718096', borderRadius: '12px', fontSize: '12px', whiteSpace: 'nowrap', fontWeight: 'bold' }}><Eye aria-hidden="true" /> 檢視模式</span>
              )}
            </div>
            <div style={{ flex: 1, display: 'flex', justifyContent: 'flex-end' }}>
              {canEdit && (
                <button onClick={openShare} style={{ padding: '8px 16px', backgroundColor: '#ebf8ff', color: '#3182ce', border: '1px solid #bee3f8', borderRadius: '8px', cursor: 'pointer', fontSize: '15px', fontWeight: 'bold', transition: 'all 0.2s', boxShadow: '0 2px 4px rgba(49, 130, 206, 0.1)' }}>分享</button>
              )}
            </div>
          </div>

          <div role="status" style={{ textAlign: 'center', color: '#718096', fontSize: '0.8em', marginBottom: '8px' }}>{syncStatus}</div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: '10px' }}>
            <button onClick={() => { if (activeTab !== 'itinerary') setWishlistExpanded(false); setActiveTab('itinerary'); }} style={getTabStyle('itinerary')}>行程看板</button>
            <button onClick={() => setActiveTab('shopping')} style={getTabStyle('shopping')}>購物清單</button>
            <button onClick={() => setActiveTab('expenses')} style={getTabStyle('expenses')}>記帳本</button>
          </div>

        </div>
      </div>

      <div style={{ padding: '20px 15px', maxWidth: '800px', margin: '0 auto', boxSizing: 'border-box' }}>

        {/* ================= 行程分頁 ================= */}
        {activeTab === 'itinerary' && (
          <>
            {canEdit && (
              <form onSubmit={handleAddItem} style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '30px', backgroundColor: '#ffffff', padding: '20px', borderRadius: '12px', boxShadow: '0 4px 6px rgba(0,0,0,0.02)', boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  <select value={selectedDay} onChange={e => setSelectedDay(Number(e.target.value))} style={{ padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', fontWeight: 600, color: '#2d3748', backgroundColor: '#f8fafc', flex: '1 1 100px', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }}><option value={0}>願望清單</option>{Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>第 {day} 天</option>))}</select>
                  <select value={newItemForm.category} onChange={e => setNewItemForm({ ...newItemForm, category: e.target.value })} style={{ padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', backgroundColor: '#fff', fontSize: '16px', flex: '1 1 100px', boxSizing: 'border-box' }}>{ITEM_CATEGORIES.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select>
                  <div style={{ display: 'flex', alignItems: 'center', backgroundColor: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0 10px', flex: '1 1 120px', boxSizing: 'border-box' }}><Clock3 aria-hidden="true" /><input type="time" value={newItemForm.start_time} onChange={e => setNewItemForm({ ...newItemForm, start_time: e.target.value })} style={{ border: 'none', outline: 'none', padding: '12px 5px', width: '100%', backgroundColor: 'transparent', fontSize: '16px', boxSizing: 'border-box' }} /></div>
                </div>
                <input type="text" placeholder="想去的景點..." value={newItemForm.content} onChange={e => setNewItemForm({ ...newItemForm, content: e.target.value })} required style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                {newItemForm.content.trim() && <input type="url" placeholder="Google Map 連結 (選填)" value={newItemForm.map_url} onChange={e => setNewItemForm({ ...newItemForm, map_url: e.target.value })} style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />}
                <button type="submit" style={{ padding: '12px', backgroundColor: '#38b2ac', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 600, fontSize: '16px', boxSizing: 'border-box', width: '100%' }}>＋ 加入</button>
              </form>
            )}
            <DragDropContext onBeforeCapture={() => { dragActiveRef.current = true; setDragActive(true); }} onDragEnd={result => { dragActiveRef.current = false; setDragActive(false); onDragEnd(result); }}>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {renderDayColumn(0, '願望清單')}
                {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => renderDayColumn(day))}
              </div>
            </DragDropContext>
          </>
        )}

        {/* ================= 購物分頁 ================= */}
        {activeTab === 'shopping' && (
          <div style={{ backgroundColor: '#ffffff', padding: '25px', borderRadius: '16px', boxShadow: '0 10px 30px rgba(0,0,0,0.05)', boxSizing: 'border-box' }}>
            <h2 style={{ color: '#2c7a7b', marginTop: 0, fontWeight: 600 }}><ShoppingCart aria-hidden="true" /> 購物清單</h2>

            {canEdit && (
              <form onSubmit={handleAddShop} style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '25px', background: '#f0f9ff', padding: '20px', borderRadius: '12px', border: '1px solid #bae3ff', boxSizing: 'border-box' }}>
                <input type="text" placeholder="想買什麼？ (如: 防曬乳)" value={newShopForm.name} onChange={e => setNewShopForm({ ...newShopForm, name: e.target.value })} required style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                <div className="shopping-extra-fields" hidden={!newShopForm.name.trim()}>
                <input type="text" placeholder="哪裡買？ (如: 機場免稅店)" value={newShopForm.location} onChange={e => setNewShopForm({ ...newShopForm, location: e.target.value })} style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <label htmlFor="shop-upload" style={{ flex: '1 1 120px', padding: '12px', backgroundColor: newShopForm.item_image ? '#ebf8ff' : '#fff', color: newShopForm.item_image ? '#2b6cb0' : '#4a5568', borderRadius: '8px', border: newShopForm.item_image ? '1px solid #3182ce' : '1px dashed #cbd5e0', textAlign: 'center', cursor: 'pointer', fontWeight: 600, fontSize: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.2s', boxSizing: 'border-box' }}>{newShopForm.item_image ? <><Check aria-hidden="true" /> 已選圖片</> : <><ImageIcon aria-hidden="true" /> 選相片</>}</label>
                  <input id="shop-upload" className="visually-hidden-file" type="file" accept="image/*" onChange={e => setNewShopForm({ ...newShopForm, item_image: e.target.files[0] })} />
                  <button type="submit" style={{ flex: '1 1 120px', padding: '12px', backgroundColor: '#38b2ac', color: 'white', border: 'none', borderRadius: '8px', fontWeight: 600, outline: 'none', cursor: 'pointer', fontSize: '16px', boxSizing: 'border-box' }}>＋ 新增</button>
                </div>
                </div>
              </form>
            )}

            <ul style={{ listStyle: 'none', padding: 0 }}>
              {Array.isArray(shoppingItems) && shoppingItems.map(item => (
                <li key={item.id} style={{ marginBottom: '10px', opacity: item.is_bought ? 0.6 : 1 }}>
                  {editingShopId === item.id ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%', backgroundColor: '#f8fafc', padding: '15px', borderRadius: '12px', border: '1px solid #e2e8f0', boxSizing: 'border-box' }}>
                      <input type="text" value={editShopForm.name} onChange={e => setEditShopForm({ ...editShopForm, name: e.target.value })} required style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                      <input type="text" value={editShopForm.location} onChange={e => setEditShopForm({ ...editShopForm, location: e.target.value })} placeholder="哪裡買？" style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                        <button onClick={() => setEditingShopId(null)} style={{ padding: '6px 12px', border: 'none', background: '#e2e8f0', borderRadius: '6px', cursor: 'pointer', fontSize: '15px' }}>取消</button>
                        <button onClick={saveEditedShop} style={{ padding: '6px 12px', border: 'none', background: '#319795', color: '#fff', borderRadius: '6px', cursor: 'pointer', fontWeight: 600, fontSize: '15px' }}>儲存</button>
                      </div>
                    </div>
                  ) : (
                    <SwipeableItem
                      canEdit={canEdit}
                      onEdit={() => { setEditingShopId(item.id); setEditShopForm(item); }}
                      onDelete={() => deleteShopItem(item.id)}
                      isOpen={openSwipeId === `shop-${item.id}`}
                      onOpen={() => setOpenSwipeId(`shop-${item.id}`)}
                      onClose={() => setOpenSwipeId(null)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', backgroundColor: '#ffffff', boxSizing: 'border-box', width: '100%', gap: '10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                          <input type="checkbox" checked={item.is_bought} onChange={() => toggleBoughtStatus(item)} disabled={!canEdit} style={{ width: '22px', height: '22px', cursor: canEdit ? 'pointer' : 'default', accentColor: '#38b2ac', flexShrink: 0 }} />
                          {item.image_url && <AuthenticatedImage imageUrl={item.image_url} token={token} baseUrl={BASE_URL} alt="商品" style={{ width: '45px', height: '45px', borderRadius: '6px', objectFit: 'cover', border: '1px solid #ddd', flexShrink: 0 }} />}
                          <div style={{ flex: 1, minWidth: 0, textDecoration: item.is_bought ? 'line-through' : 'none' }}>
                            <strong style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', color: '#2d3748', fontSize: '1.05em', wordBreak: 'break-word' }}>{item.name}</strong>
                            {item.location && <span style={{ fontSize: '0.85em', color: '#718096', display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word', marginTop: '4px' }}><MapPin aria-hidden="true" /> {item.location}</span>}
                          </div>
                        </div>
                      </div>
                    </SwipeableItem>
                  )}
                </li>
              ))}
              {shoppingItems.length === 0 && <div style={{ textAlign: 'center', color: '#a0aec0', padding: '20px 0' }}>清單空空的！</div>}
            </ul>
          </div>
        )}

        {/* ================= 記帳分頁 ================= */}
        {activeTab === 'expenses' && (
          <div style={{ backgroundColor: '#ffffff', padding: '25px', borderRadius: '16px', boxShadow: '0 10px 30px rgba(0,0,0,0.05)', boxSizing: 'border-box' }}>
            <section className="expense-summary">
              <button type="button" className="expense-summary-toggle" aria-expanded={expenseSummaryExpanded} aria-controls="expense-summary-details" onClick={() => setExpenseSummaryExpanded(value => !value)}>
                <span className="expense-summary-heading">
                  <strong>目前總花費</strong>
                  <span>≈ {totalTwdExpense.toLocaleString()} TWD</span>
                  {filteredExpenses.some(exp => ['fallback', 'stale_cache'].includes(exp.rate_source)) && <small>含估算匯率</small>}
                  {expenseFilterDay !== -1 && <small>旅程總支出 ≈ {tripTotalTwd.toLocaleString()} TWD{expenses.some(exp => ['fallback', 'stale_cache'].includes(exp.rate_source)) ? '（含估算匯率）' : ''}</small>}
                </span>
                {expenseSummaryExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              </button>
              <div id="expense-summary-details" hidden={!expenseSummaryExpanded} className="expense-summary-details">
                {expenseSummaryExpanded && <>
                <div><strong>原始幣別</strong> {Object.keys(totalsByCurrency).length ? Object.entries(totalsByCurrency).map(([cur, amt]) => <span key={cur} className="expense-summary-currency">{amt.toLocaleString()} {cur}</span>) : <span>0 {baseCurrency}</span>}</div>
                {Object.keys(categoryTotals).length > 0 && <div className="expense-category-list" aria-label="消費分類統計">
                  {EXPENSE_CATEGORIES.map(cat => categoryTotals[cat.name] && <div key={cat.name} className="expense-category-row">
                    <strong>{cat.icon} {cat.name}</strong>
                    <span>{Object.entries(categoryTotals[cat.name].currencies).map(([cur, amt]) => `${amt.toLocaleString()} ${cur}`).join('、')} · ≈ {categoryTotals[cat.name].twd.toLocaleString()} TWD</span>
                  </div>)}
                </div>}
                </>}
              </div>
            </section>

            <label className="expense-currency-select">預設幣別：
              <select value={baseCurrency} onChange={e => setBaseCurrency(e.target.value)}>
                {CURRENCY_OPTIONS.map(cur => (<option key={cur.code} value={cur.code}>{cur.label}</option>))}
              </select>
            </label>

            {canEdit && (
              <>
                <div style={{ marginBottom: '15px' }}>
                  <label style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '15px', backgroundColor: isScanning ? '#e2e8f0' : '#e6fffa', color: isScanning ? '#718096' : '#234e52', borderRadius: '12px', border: `2px dashed ${isScanning ? '#cbd5e0' : '#319795'}`, cursor: isScanning ? 'not-allowed' : 'pointer', fontWeight: 600, fontSize: '16px', transition: 'all 0.3s' }}>
                    {isScanning ? <><Bot aria-hidden="true" /> AI 正在看發票中...</> : <><Sparkles aria-hidden="true" /> AI 自動掃描發票</>}
                    <input className="visually-hidden-file" type="file" accept="image/*" capture="environment" onChange={handleAIScan} disabled={isScanning} />
                  </label>
                </div>

                <form onSubmit={handleAddExpense} style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '30px', background: '#fffaf0', padding: '20px', borderRadius: '12px', border: '1px solid #f6e05e', boxSizing: 'border-box' }}>
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                    <input type="number" step="any" placeholder={`金額 (${baseCurrency})`} value={newExpense.amount} required onChange={(e) => setNewExpense({ ...newExpense, amount: e.target.value })} style={{ flex: '1 1 120px', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                    <select value={newExpense.category} onChange={(e) => setNewExpense({ ...newExpense, category: e.target.value })} style={{ flex: '1 1 120px', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', backgroundColor: '#fff', fontSize: '16px', boxSizing: 'border-box' }}>{EXPENSE_CATEGORIES.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select>
                  </div>
                  <input type="text" placeholder="消費明細" value={newExpense.description} onChange={(e) => setNewExpense({ ...newExpense, description: e.target.value })} style={{ padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontSize: '16px', width: '100%', boxSizing: 'border-box' }} />
                  <select aria-label="新增記帳日期" value={newExpense.day_number} onChange={(e) => setNewExpense({ ...newExpense, day_number: Number(e.target.value) })} style={{ padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', backgroundColor: '#fff', fontSize: '16px', width: '100%', boxSizing: 'border-box' }}>
                    <option value={0}>事前預約 / 門票</option>
                    {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>Day {day} ({getDisplayDate(currentTrip.start_date, day)})</option>))}
                  </select>
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                    <label htmlFor="receipt-upload" style={{ flex: 1, padding: '12px', backgroundColor: newExpense.receipt_image ? '#ebf8ff' : '#fff', color: newExpense.receipt_image ? '#2b6cb0' : '#4a5568', borderRadius: '8px', border: newExpense.receipt_image ? '1px solid #3182ce' : '1px dashed #cbd5e0', textAlign: 'center', cursor: 'pointer', fontWeight: 600, fontSize: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box' }}>{newExpense.receipt_image ? '照片已準備' : '附加發票照'}</label>
                    <input id="receipt-upload" className="visually-hidden-file" type="file" accept="image/*" capture="environment" onChange={e => setNewExpense({ ...newExpense, receipt_image: e.target.files[0] })} />
                    <button type="submit" style={{ flex: 1, padding: '12px', backgroundColor: '#f56565', color: 'white', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }}>＋ 記一筆</button>
                  </div>
                </form>
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', padding: '0 5px' }}>
              <h3 style={{ margin: 0, color: '#2d3748', fontSize: '1.1em', fontWeight: 600 }}><ReceiptText aria-hidden="true" /> 收據紀錄</h3>
              <select aria-label="篩選記帳日期" value={expenseFilterDay} onChange={e => setExpenseFilterDay(Number(e.target.value))} style={{ padding: '6px 10px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', backgroundColor: '#f8fafc', fontSize: '14px', fontWeight: 600, color: '#4a5568', cursor: 'pointer' }}>
                <option value={-1}>顯示全部天數</option>
                <option value={0}>事前預約 / 門票</option>
                {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>Day {day} ({getDisplayDate(currentTrip.start_date, day)})</option>))}
              </select>
            </div>

            <ul style={{ listStyle: 'none', padding: 0 }}>
              {filteredExpenses.map((exp, index) => {
                const isSmartExp = (() => { try { return !!JSON.parse(exp.description)?.store_name; } catch { return false; } })();
                return (
                  <li key={exp.id} style={{ marginBottom: '10px' }}>
                    {expenseFilterDay === -1 && (index === 0 || filteredExpenses[index - 1].day_number !== exp.day_number) && <h4>{exp.day_number === 0 ? '事前預約 / 門票' : `Day ${exp.day_number} (${getDisplayDate(currentTrip.start_date, exp.day_number)})`}</h4>}
                    {editingExpenseId === exp.id ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%', backgroundColor: '#f8fafc', padding: '15px', borderRadius: '12px', border: '1px solid #e2e8f0', boxSizing: 'border-box' }}>
                        <input type="number" step="any" value={editExpenseForm.amount} onChange={e => setEditExpenseForm({ ...editExpenseForm, amount: e.target.value })} placeholder={`金額 (${editExpenseForm.currency})`} style={{ width: '100%', padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                        <label>幣別 <select aria-label="編輯記帳幣別" value={editExpenseForm.currency || 'JPY'} onChange={e => setEditExpenseForm({ ...editExpenseForm, currency: e.target.value })}>{CURRENCY_OPTIONS.map(cur => <option key={cur.code} value={cur.code}>{cur.label}</option>)}</select></label>
                        <select value={editExpenseForm.category} onChange={e => setEditExpenseForm({ ...editExpenseForm, category: e.target.value })} style={{ width: '100%', padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box', backgroundColor: '#fff' }}>{EXPENSE_CATEGORIES.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select>
                        <select value={editExpenseForm.day_number !== undefined ? editExpenseForm.day_number : 1} onChange={(e) => setEditExpenseForm({ ...editExpenseForm, day_number: Number(e.target.value) })} style={{ width: '100%', padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box', backgroundColor: '#fff' }}>
                          <option value={0}>事前預約 / 門票</option>
                          {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>Day {day}</option>))}
                        </select>
                        <input type="text" value={editExpenseForm.description} onChange={e => setEditExpenseForm({ ...editExpenseForm, description: e.target.value })} placeholder="消費明細" style={{ width: '100%', padding: '10px', borderRadius: '6px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '5px' }}>
                          <button onClick={() => setEditingExpenseId(null)} style={{ padding: '8px 16px', border: 'none', background: '#e2e8f0', color: '#4a5568', borderRadius: '6px', cursor: 'pointer', fontSize: '15px', fontWeight: 600 }}>取消</button>
                          <button onClick={saveEditedExpense} style={{ padding: '8px 16px', border: 'none', background: '#f56565', color: '#fff', borderRadius: '6px', cursor: 'pointer', fontWeight: 600, fontSize: '15px' }}>儲存</button>
                        </div>
                      </div>
                    ) : (
                      <SwipeableItem
                        canEdit={canEdit}
                        onEdit={() => { setEditingExpenseId(exp.id); setEditExpenseForm(exp); }}
                        onDelete={() => deleteExpense(exp.id)}
                        isOpen={openSwipeId === `exp-${exp.id}`}
                        onOpen={() => setOpenSwipeId(`exp-${exp.id}`)}
                        onClose={() => setOpenSwipeId(null)}
                      >
                        <div className="expense-row" style={{ display: 'flex', alignItems: 'center', padding: '12px 16px', backgroundColor: '#ffffff', boxSizing: 'border-box' }}>

                          <div style={{ fontSize: '1.5em', marginRight: '12px', flexShrink: 0, width: '42px', height: '42px', backgroundColor: '#f8fafc', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid #e2e8f0' }}>
                            {EXPENSE_CATEGORIES.find(c => c.name === exp.category)?.icon || <CircleHelp aria-hidden="true" />}
                          </div>

                          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '4px' }}>
                            <div style={{ fontSize: '1.05em', lineHeight: '1.2' }}>
                              {renderSmartDescription(exp)}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.8em', color: '#718096' }}>
                              <span>{exp.category}</span>
                              <span style={{ fontSize: '0.6em' }}>●</span>
                              <span style={{ fontWeight: exp.day_number === 0 ? 600 : 'normal', color: exp.day_number === 0 ? '#3182ce' : 'inherit' }}>
                                {exp.day_number === 0 ? '事前預約' : `Day ${exp.day_number}`}
                              </span>
                            </div>
                          </div>

                          <div className="expense-amount" style={{ textAlign: 'right', marginLeft: '10px', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', justifyContent: 'center' }}>
                            <strong style={{ color: '#e53e3e', fontSize: '1.15em', lineHeight: '1.1' }}>
                              {Number(exp.amount).toLocaleString()} <span style={{ fontSize: '0.6em', color: '#a0aec0' }}>{exp.currency || 'JPY'}</span>
                            </strong>
                            <span style={{ fontSize: '0.8em', color: '#a0aec0', marginTop: '4px' }}>
                              ≈ {exp.twd_amount != null ? Number(exp.twd_amount).toLocaleString() : '---'} TWD
                            </span>
                            {['fallback', 'stale_cache'].includes(exp.rate_source) && <span style={{ fontSize: '0.75em', color: '#718096' }}>估算匯率</span>}
                            {exp.image_url && !isSmartExp && (
                              <button
                                type="button"
                                onClick={() => { setReceiptModalData({ image_url: exp.image_url }); setIsReceiptModalForPreview(false); }}
                                onTouchStart={(e) => e.stopPropagation()}
                                onMouseDown={(e) => e.stopPropagation()}
                                style={{ textDecoration: 'none', marginTop: '4px', fontSize: '0.75em', backgroundColor: '#edf2f7', color: '#4a5568', padding: '2px 6px', borderRadius: '4px', border: 'none', cursor: 'pointer' }}
                              >
                                <ImageIcon aria-hidden="true" /> 照片
                              </button>
                            )}
                          </div>

                        </div>
                      </SwipeableItem>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
export default App
