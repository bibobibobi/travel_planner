import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { DragDropContext, Droppable, Draggable, useMouseSensor, useKeyboardSensor, useTouchSensor } from '@hello-pangea/dnd'
import Auth from './Auth'
import SwipeableItem from './SwipeableItem'
import { itineraryPlace, mapLink, mapLabel } from './itineraryMaps'
import { apiFetch, authClient } from './authClient'
import { getDefaultTripDay, getTripDayForDate, getTripDays, toLocalDateInputValue } from './dateUtils'
// 💡 新增引入 socket.io-client
import { io } from 'socket.io-client'
import { ArrowLeftRight, Bed, Bookmark, Bot, CalendarDays, Car, Check, ChevronDown, ChevronRight, ChevronUp, Clock3, Ellipsis, Eye, Image as ImageIcon, Languages, Link, MapPin, Plane, ReceiptText, ShoppingBag, ShoppingCart, Smartphone, Sparkles, StickyNote, UserMinus, Users, Utensils, Wallet, X } from 'lucide-react'
import { parseReceiptDescription, receiptTitle } from './receiptUtils'
import './App.css'
import TranslationPage from './TranslationPage'
import IOSShortcut from './IOSShortcut'
import useTranslation from './useTranslation'

// Touch may long-press the card. The time label remains the native mouse and
// keyboard handle, so an ordinary mouse swipe on the card still opens actions.
function useItineraryTouchSensor(api) {
  const touchApi = useMemo(() => ({
    ...api,
    findClosestDraggableId(event) {
      const target = event.target;
      if (!(target instanceof Element) || event.touches?.length > 1 ||
          target.closest('a, button, input, select, textarea, [contenteditable="true"]')) return null;
      const card = target.closest('.itinerary-card');
      if (!card) return api.findClosestDraggableId(event);
      const row = card.closest('[data-rfd-draggable-id]');
      if (!row?.querySelector('[data-rfd-drag-handle-draggable-id]')) return null;
      return row.getAttribute('data-rfd-draggable-id');
    }
  }), [api]);
  useTouchSensor(touchApi);
}

const itinerarySensors = [useMouseSensor, useKeyboardSensor, useItineraryTouchSensor];

function LoadingSkeleton({ kind }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setVisible(true), 180); return () => clearTimeout(timer); }, []);
  if (!visible) return null;
  return <div role="status" aria-label="正在載入資料" className={`skeleton skeleton-${kind}`}><div aria-hidden="true"><i /><i /><i /></div></div>;
}

function ItineraryNote({ memo, expanded, onToggle }) {
  const textRef = useRef(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const element = textRef.current;
    if (!element) return undefined;
    let active = true;
    const measure = () => {
      const lineHeight = parseFloat(window.getComputedStyle(element).lineHeight);
      if (active && lineHeight && element.clientWidth) setOverflow(element.scrollHeight > lineHeight * 2 + 1);
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    window.addEventListener('resize', measure);
    queueMicrotask(measure);
    document.fonts?.ready.then(measure);
    return () => { active = false; observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [memo, expanded]);
  return <div className="itinerary-note"><StickyNote aria-hidden="true" /><div className="itinerary-note-content"><span ref={textRef} className={expanded ? 'note-text expanded' : 'note-text'}>{memo}</span>{(overflow || expanded) && <button type="button" className="note-toggle" aria-expanded={expanded} onMouseDown={event => event.stopPropagation()} onTouchStart={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onToggle(); }}>{expanded ? '收起備註' : '展開完整備註'}</button>}</div></div>;
}

function ItineraryMemo({ value, onChange, sheetOpen }) {
  const textareaRef = useRef(null);
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || !textarea.getClientRects().length) return;
    const nameInput = textarea.previousElementSibling;
    const nameStyle = window.getComputedStyle(nameInput);
    const minimum = nameInput.getBoundingClientRect().height;
    textarea.style.fontFamily = nameStyle.fontFamily;
    textarea.style.fontWeight = nameStyle.fontWeight;
    textarea.style.lineHeight = nameStyle.lineHeight;
    const lineHeight = parseFloat(nameStyle.lineHeight) || parseFloat(nameStyle.fontSize) * 1.2;
    const borderHeight = parseFloat(nameStyle.borderTopWidth) + parseFloat(nameStyle.borderBottomWidth);
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.max(minimum, Math.min(textarea.scrollHeight + borderHeight, minimum + lineHeight * 4))}px`;
  }, [value, sheetOpen]);
  return <textarea ref={textareaRef} className="new-itinerary-memo" rows={1} placeholder="備註（選填）" value={value} onChange={onChange} />;
}

function DayNavigation({ totalDays, selected, today, dateLabel, onSelect, mobile = false }) {
  const stripRef = useRef(null);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const button = strip?.querySelector('[aria-current="date"]');
    if (!strip || !button) return;
    if (mobile) {
      strip.scrollTop = button.offsetTop - (strip.clientHeight - button.offsetHeight) / 2;
      return;
    }
    const left = strip.scrollLeft + button.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - button.offsetWidth) / 2;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    strip.scrollTo?.({ left, behavior: reduced ? 'auto' : 'smooth' });
  }, [selected, mobile]);
  return <nav ref={stripRef} className={mobile ? 'itinerary-days' : 'day-navigation'} aria-label="快速跳轉日期">
    {mobile && <button type="button" aria-current={selected === 0 ? 'date' : undefined} onClick={() => onSelect(0)}>願望清單</button>}
    {Array.from({ length: totalDays }, (_, i) => i + 1).map(day =>
      <button type="button" key={day} aria-current={selected === day ? 'date' : undefined} onClick={() => onSelect(day)}>
        <span>{dateLabel(day)}</span>{today === day && <small>今天</small>}
      </button>
    )}
  </nav>;
}

function MobileToolbar({ tab, onAdd, children }) {
  const label = { itinerary: '行程', shopping: '購物', expenses: '記帳' }[tab];
  return (
    <div className="mobile-toolbar" role="group" aria-label={label + '工具列'}>
      {children}
      {onAdd && <button type="button" className={`add-fab ${tab}`}
        aria-label={`新增${label}${tab === 'shopping' ? '項目' : ''}`} onClick={onAdd}>＋</button>}
    </div>
  );
}

function ShoppingProgress({ bought, total, mode, onChange }) {
  const grouped = mode === 'location';
  return (
    <div className="toolbar-info shopping-info">
      <div className="toolbar-heading">
        <strong>購物進度</strong>
        <span className="toolbar-value">{bought} / {total}</span>
        <progress aria-label="購物進度" value={bought} max={total || 1} />
      </div>
      <button type="button" className="shopping-mode-toggle"
        aria-label={grouped ? '分組，切換至一般清單' : '一般，切換至依地點分組'}
        onClick={() => onChange(grouped ? 'general' : 'location')}>
        {grouped ? '分組' : '一般'}<ArrowLeftRight aria-hidden="true" />
      </button>
    </div>
  );
}

function AddSheet({ open, onClose, title, closeLabel = '關閉新增表單', error, suspended, children }) {
  const panelRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panelRef.current?.focus({ preventScroll: true });
    return () => { document.body.style.overflow = overflow; if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, [open]);
  const onKeyDown = event => {
    if (suspended) return;
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const controls = [...panelRef.current.querySelectorAll('button:not([disabled]), input:not([disabled]):not([type="file"]), select:not([disabled]), textarea:not([disabled])')].filter(element => element.getClientRects().length);
    if (!controls.length) return;
    if (event.shiftKey && (document.activeElement === controls[0] || document.activeElement === panelRef.current)) { event.preventDefault(); controls.at(-1).focus(); }
    else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
  };
  return <div className={`add-sheet ${open ? 'is-open' : ''}`}>
    {open && <div className="add-sheet-backdrop" onClick={onClose} />}
    <div className="add-sheet-panel" ref={panelRef} tabIndex={open ? -1 : undefined} role={open ? 'dialog' : undefined} aria-modal={open ? 'true' : undefined} aria-label={open ? title : undefined} onKeyDown={onKeyDown}>
      <div className="add-sheet-heading"><strong>{title}</strong><button type="button" aria-label={closeLabel} onClick={onClose}><X aria-hidden="true" /></button></div>
      {open && error && <div role="alert">{error}</div>}
      {children}
    </div>
  </div>;
}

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

function ExpenseDetail({ expense, trip, canEdit, token, baseUrl, error, onClose, onEdit, onDelete, onEnlarge, suspended }) {
  const dialogRef = useRef(null);
  const [photoOpen, setPhotoOpen] = useState(false);
  const { details } = parseReceiptDescription(expense.description);
  const money = value => Number(value).toLocaleString(undefined, { maximumFractionDigits: 8 });
  const hasNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  useEffect(() => {
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    return () => { document.body.style.overflow = overflow; if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const onKeyDown = event => {
    if (suspended) return;
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const controls = [...dialogRef.current.querySelectorAll('button:not([disabled])')];
    if (!controls.length) return;
    if (event.shiftKey && (document.activeElement === dialogRef.current || document.activeElement === controls[0])) { event.preventDefault(); controls.at(-1).focus(); }
    else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
  };
  const date = expense.day_number > 0 ? new Date(`${trip.start_date}T00:00:00`) : null;
  if (date) date.setDate(date.getDate() + expense.day_number - 1);
  return <div className="receipt-detail-overlay" onClick={onClose}>
    <section ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="收據詳情" className="receipt-detail-sheet" onClick={event => event.stopPropagation()} onKeyDown={onKeyDown}>
      <div className="receipt-detail-heading"><h2>收據詳情</h2><button type="button" aria-label="關閉收據詳情" onClick={onClose}><X aria-hidden="true" /></button></div>
      {error && <div role="alert" className="receipt-detail-error">{error}</div>}
      <h3>{receiptTitle(expense)}</h3>
      <p>{expense.category || '其他'} · {date && !Number.isNaN(date.getTime()) ? `Day ${expense.day_number} (${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()})` : '事前預約 / 門票'}</p>
      <div className="receipt-detail-amount"><strong>{money(expense.amount)} {expense.currency || 'JPY'}</strong><span>≈ {hasNumber(expense.twd_amount) ? money(expense.twd_amount) : '---'} TWD</span></div>
      {['fallback', 'stale_cache'].includes(expense.rate_source) && <small>估算匯率</small>}
      {details?.items.length > 0 && <section className="receipt-detail-section"><h4>商品明細（{details.items.length} 項）</h4>{details.items.map((item, index) => <div className="receipt-detail-line" key={index}><span>{typeof item.name === 'string' && item.name.trim() ? item.name : '未命名商品'}{hasNumber(item.qty) ? ` × ${money(item.qty)}` : ''}</span>{hasNumber(item.price) && <span>{money(item.price)} {expense.currency || 'JPY'}</span>}</div>)}</section>}
      {details && ['subtotal', 'discount', 'total'].some(key => hasNumber(details[key])) && <section className="receipt-detail-section">{[['subtotal', '小計'], ['discount', '折扣'], ['total', '最終支付']].map(([key, label]) => hasNumber(details[key]) && <div className="receipt-detail-line" key={key}><span>{label}</span><span>{money(details[key])} {expense.currency || 'JPY'}</span></div>)}</section>}
      {expense.image_url && <section className="receipt-detail-section"><button type="button" className="receipt-photo-toggle" aria-expanded={photoOpen} onClick={() => setPhotoOpen(value => !value)}>查看原始收據照片 {photoOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}</button>{photoOpen && <button type="button" className="receipt-photo-preview" aria-label="放大收據照片" onClick={onEnlarge}><AuthenticatedImage imageUrl={expense.image_url} token={token} baseUrl={baseUrl} alt="原始收據照片" /></button>}</section>}
      {canEdit && <div className="receipt-detail-actions"><button type="button" onClick={onEdit}>編輯</button><button type="button" onClick={onDelete}>刪除</button></div>}
    </section>
  </div>;
}

function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [authStatus, setAuthStatus] = useState('loading')
  const [authAttempt, setAuthAttempt] = useState(0)
  const [token, setToken] = useState(null)
  const fetch = apiFetch;

  const [trips, setTrips] = useState([])
  const [lobbyStatus, setLobbyStatus] = useState('loading')
  const lobbyLoadedRef = useRef(false)
  const [loadStatus, setLoadStatus] = useState({ items: 'loading', shopping: 'loading', expenses: 'loading' })
  const loadedRef = useRef({})
  const [currentTrip, setCurrentTrip] = useState(null)
  const [translationOpen, setTranslationOpen] = useState(false)
  const [shortcutOpen, setShortcutOpen] = useState(false)
  const translation = useTranslation()
  const clearTranslation = translation.clear
  const [editingLobbyTripId, setEditingLobbyTripId] = useState(null)
  const [lobbyEditForm, setLobbyEditForm] = useState({})
  const createNewTripForm = () => ({ title: '', start_date: toLocalDateInputValue(), end_date: toLocalDateInputValue() })
  const [newTripForm, setNewTripForm] = useState(createNewTripForm)
  const [activeTab, setActiveTab] = useState('itinerary')
  const [addSheetOpen, setAddSheetOpen] = useState(false)
  const [selectedDay, setSelectedDay] = useState(1)
  const [browseDay, setBrowseDay] = useState(1)
  const jumpPosition = useRef(null);
  const [dayPickerOpen, setDayPickerOpen] = useState(false)
  const [items, setItems] = useState([])
  const [editingItemId, setEditingItemId] = useState(null)
  const [editItemForm, setEditItemForm] = useState({})
  const [newItemForm, setNewItemForm] = useState({ content: '', start_time: '', memo: '' })
  const [shoppingItems, setShoppingItems] = useState([])
  const [shoppingMode, setShoppingMode] = useState(() => { try { return localStorage.getItem('travelShoppingMode') === 'location' ? 'location' : 'general'; } catch { return 'general'; } })
  const [expandedNotes, setExpandedNotes] = useState({})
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
  const [isMobileViewport, setIsMobileViewport] = useState(() => window.matchMedia?.('(max-width: 768px)').matches);

  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 768px)');
    if (!query?.addEventListener) return;
    const onChange = event => {
      setIsMobileViewport(event.matches);
      jumpPosition.current = null;
      setBrowseDay(previous => event.matches ? 1 : Math.max(1, previous));
      setDayPickerOpen(false);
      setExpenseSummaryExpanded(false);
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  const [receiptModalData, setReceiptModalData] = useState(null);
  const [detailExpense, setDetailExpense] = useState(null);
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
  const pendingTouch = useRef(false);
  const deferredItems = useRef(null);
  const itemsRequest = useRef(0);
  const [dragGeneration, setDragGeneration] = useState(0);
  const cancelDrag = useCallback(() => {
    if (!dragActiveRef.current && !pendingTouch.current) return;
    pendingTouch.current = false;
    dragActiveRef.current = false;
    setDragActive(false);
    setDragGeneration(value => value + 1);
    if (deferredItems.current) setItems(deferredItems.current);
    deferredItems.current = null;
  }, []);
  const [reorderPending, setReorderPending] = useState(false);
  const tabScrollPositions = useRef({ itinerary: 0, shopping: 0, expenses: 0 });
  const expenseListRef = useRef(null);
  const tabPageRef = useRef(null);
  const headerRef = useRef(null);
  const pendingRef = useRef(new Map());
  const scanAbortRef = useRef(null);
  const toastTimerRef = useRef(null);
  const [toast, setToast] = useState('');
  const [socketState, setSocketState] = useState('offline');
  useEffect(() => () => clearTimeout(toastTimerRef.current), []);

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
  const showToast = message => {
    clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => setToast(''), 2000);
  };
  const runOnce = (key, operation) => {
    if (pendingRef.current.has(key)) return Promise.resolve();
    const marker = {};
    const snapshot = capture(true);
    pendingRef.current.set(key, marker);
    clearTimeout(toastTimerRef.current);
    setToast('');
    return Promise.resolve().then(operation).catch(error => {
      if (isCurrent(snapshot) && !error.status) setRequestError(error.message === 'invalid_image' ? '圖片無法讀取，請更換圖片。' : '網路或圖片處理失敗，請稍後再試。');
    }).finally(() => {
      if (pendingRef.current.get(key) === marker) pendingRef.current.delete(key);
    });
  };
  const mapRequests = useRef(new Map());
  const cancelMapRequests = useCallback(() => {
    mapRequests.current.forEach(controller => controller.abort());
    mapRequests.current.clear();
  }, []);
  useEffect(() => cancelMapRequests, [cancelMapRequests]);
  const invalidateTrip = useCallback(() => {
    cancelMapRequests();
    dragActiveRef.current = false;
    pendingTouch.current = false;
    deferredItems.current = null;
    setReorderPending(false);
    setDragActive(false);
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    loadedRef.current = {};
    setLoadStatus({ items: 'loading', shopping: 'loading', expenses: 'loading' });
    setExpandedNotes({});
    pendingRef.current.clear();
    clearTimeout(toastTimerRef.current);
    setToast('');
    setBrowseDay(1);
    jumpPosition.current = null;
    setDayPickerOpen(false);
    setAddSheetOpen(false);
    setExpenseSummaryExpanded(false);
    lifecycleRef.current.trip++;
    lifecycleRef.current.scan++;
    subscriptionRef.current = null;
    selectedTripRef.current = null;
    setIsScanning(false);
    setReceiptModalData(null);
    setDetailExpense(null);
    setShareLink('');
    setShareModalOpen(false);
    setNewItemForm({ content: '', start_time: '', memo: '' });
    setEditingItemId(null);
    setEditItemForm({});
    setNewShopForm({ name: '', location: '', item_image: null });
    setEditingShopId(null);
    setEditShopForm({});
    setNewExpense({ amount: '', category: '飲食', description: '', day_number: 1, receipt_image: null });
    setEditingExpenseId(null);
    setEditExpenseForm({});
  }, [cancelMapRequests]);
  const invalidateSession = useCallback(() => {
    lifecycleRef.current.session++;
    clearTranslation();
    setTranslationOpen(false);
    setShortcutOpen(false);
    invalidateTrip();
    setTrips([]);
    lobbyLoadedRef.current = false;
    setLobbyStatus('loading');
    setItems([]);
    setExpenses([]);
    setShoppingItems([]);
    setNewTripForm(createNewTripForm());
    setEditingLobbyTripId(null);
    setLobbyEditForm({});
  }, [invalidateTrip, clearTranslation]);
  const [syncStatus, setSyncStatus] = useState('尚未連線');
  const [requestError, setRequestError] = useState('');
  const recordLoaded = useCallback((endpoint, data, setter) => {
    if (!Array.isArray(data)) throw new Error('invalid_list');
    if (endpoint === 'items' && dragActiveRef.current) {
      deferredItems.current = data;
      return;
    }
    loadedRef.current[endpoint] = true;
    setter(data);
    setLoadStatus(previous => ({ ...previous, [endpoint]: data.length ? 'success' : 'empty' }));
  }, []);

  useEffect(() => localStorage.setItem('travelBaseCurrency', baseCurrency), [baseCurrency]);
  useEffect(() => { try { localStorage.setItem('travelShoppingMode', shoppingMode); } catch { /* preference storage is optional */ } }, [shoppingMode]);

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
    if (event === 'token') { cancelMapRequests(); setToken(value); setIsLoggedIn(true); setAuthStatus('authenticated'); }
    if (event === 'error') setRequestError(detail);
    if (event === 'invalid' || event === 'logout') {
      invalidateSession(); setToken(null); setIsLoggedIn(false); setCurrentTrip(null); setSocket(null); setAuthStatus('anonymous');
      if (event === 'invalid' && detail) setRequestError('登入已失效，請重新登入。');
    }
    if (event === 'external-login') { invalidateSession(); setIsLoggedIn(false); setToken(null); setCurrentTrip(null); setAuthStatus('loading'); setAuthAttempt(value => value + 1); }
  }), [invalidateSession, cancelMapRequests]);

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
      setSocketState('connecting');
      if (error.message === 'Connection rejected by server') {
        setSyncStatus('即時同步驗證中，正在嘗試恢復');
        authClient.refresh().catch(() => setSyncStatus('即時同步暫時無法連線，請稍後重試'));
      } else {
        setSyncStatus('即時同步連線失敗，正在重試');
      }
    };
    const onReconnectFailed = () => { if (socketRef.current === newSocket && authClient.getToken() === token) { setSocketState('offline'); setSyncStatus('即時同步無法連線，請重新整理頁面'); } };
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
        const requestId = endpoint === 'items' ? ++itemsRequest.current : null;
        fetch(`${API_BASE}/${endpoint}?trip_id=${currentTripId}`, {
          headers: { Authorization: `Bearer ${token}` }
        }).then(res => res.json()).then(data => {
          if (active && subscriptionRef.current === subscription && socketRef.current === socket && authClient.getToken() === token) {
            if (requestId === null || requestId === itemsRequest.current) recordLoaded(endpoint, data, setData);
          }
        }).catch(error => {
          if (!active || (requestId !== null && requestId !== itemsRequest.current)) return;
          if (endpoint === 'items' && !loadedRef.current.items) {
            setLoadStatus(previous => ({ ...previous, items: 'error' }));
          }
          if (error.status === 403) checkAccess();
          else setSyncStatus('無法更新旅程資料，請稍後重試');
        });
      };
      // 告訴伺服器：我進入這個行程了，請把我加進該行程的廣播房間
      const join = () => {
        if (!active || !socket.connected || socketRef.current !== socket) return;
        setSocketState('connecting');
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
            setSocketState('offline');
            setSyncStatus('即時更新訂閱失敗，請重新選取行程');
            return;
          }
          setSocketState('connected'); setSyncStatus('即時更新已連線');
          checkAccess();
          refresh('items', setItems);
          refresh('shopping', setShoppingItems);
          refresh('expenses', setExpenses);
        });
      };
      const onDisconnect = () => { attempt++; setSocketState('connecting'); setSyncStatus('即時同步已中斷，正在重連'); };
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
            if (updated.role === 'viewer' && currentTripRef.current?.role !== 'viewer') {
              cancelDrag();
              cancelMapRequests();
              setOpenSwipeId(null);
              setEditingItemId(null);
            }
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
  }, [socket, currentTripId, token, API_BASE, invalidateTrip, fetch, recordLoaded, cancelMapRequests, cancelDrag]);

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

  function fetchTrips() { const snapshot = capture(); return fetch(`${API_BASE}/trips`, { headers: getAuthHeaders() }).then(res => res.json()).then(guard(snapshot, data => { if (!Array.isArray(data)) throw new Error('invalid_list'); lobbyLoadedRef.current = true; setTrips(data); setLobbyStatus(data.length ? 'success' : 'empty'); })).catch(guard(snapshot, () => { if (!lobbyLoadedRef.current) setLobbyStatus('error'); })); }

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

  const closeAddSheet = useCallback(() => {
    lifecycleRef.current.scan++;
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    pendingRef.current.delete('scan');
    setIsScanning(false);
    setAddSheetOpen(false);
  }, []);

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
  // Trip retrieval intentionally runs only after login state changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn])

  const changeTab = useCallback((nextTab) => {
    if (nextTab === activeTab) return;
    cancelDrag();
    setDayPickerOpen(false);
    closeAddSheet();
    if (isMobileViewport) setExpenseSummaryExpanded(false);
    const getScrollContainer = () => expenseListRef.current || tabPageRef.current;
    const currentList = getScrollContainer();
    tabScrollPositions.current[activeTab] = currentList?.scrollTop || window.scrollY;
    setActiveTab(nextTab);
    requestAnimationFrame(() => {
      const top = tabScrollPositions.current[nextTab] || 0;
      const list = getScrollContainer();
      if (list && getComputedStyle(list).overflowY === 'auto') {
        list.scrollTop = top;
      } else if (!navigator.userAgent.includes('jsdom')) {
        window.scrollTo({ top, behavior: 'auto' });
      }
    });
  }, [activeTab, closeAddSheet, isMobileViewport, cancelDrag]);
  const selectTrip = (trip) => {
    const defaultDay = getDefaultTripDay(trip.start_date, trip.end_date);
    invalidateTrip(); selectedTripRef.current = trip.id; setSocketState('offline'); setSyncStatus('等待即時同步連線'); setCurrentTrip(trip);
    setItems([]); setShoppingItems([]); setExpenses([]);
    setSelectedDay(defaultDay); setNewExpense({ amount: '', category: '飲食', description: '', day_number: defaultDay, receipt_image: null });
    setExpenseFilterDay(-1); setWishlistExpanded(false); tabScrollPositions.current = { itinerary: 0, shopping: 0, expenses: 0 };
    fetchItems(trip.id); fetchExpenses(trip.id); fetchShopping(trip.id);
  }
  const fetchTripData = (endpoint, tripId, setter) => {
    const snapshot = capture(true);
    const requestId = endpoint === 'items' ? ++itemsRequest.current : null;
    const latest = () => selectedTripRef.current === tripId && (requestId === null || requestId === itemsRequest.current);
    return fetch(`${API_BASE}/${endpoint}?trip_id=${tripId}`, { headers: getAuthHeaders() })
      .then(res => res.json())
      .then(guard(snapshot, data => { if (latest()) recordLoaded(endpoint, data, setter); }))
      .catch(guard(snapshot, () => {
        if (latest() && !loadedRef.current[endpoint]) setLoadStatus(previous => ({ ...previous, [endpoint]: 'error' }));
      }));
  };
  const fetchItems = (tripId) => fetchTripData('items', tripId, setItems)
  const fetchExpenses = (tripId) => fetchTripData('expenses', tripId, setExpenses)
  const fetchShopping = (tripId) => fetchTripData('shopping', tripId, setShoppingItems)

  const canEdit = currentTrip && (currentTrip.role === 'owner' || currentTrip.role === 'editor');
  const boughtCount = shoppingItems.filter(item => item.is_bought).length;
  const shoppingGroups = new Map();
  for (const item of shoppingItems) {
    const location = typeof item.location === 'string' ? item.location.trim() : '';
    const key = location || null;
    if (!shoppingGroups.has(key)) shoppingGroups.set(key, []);
    shoppingGroups.get(key).push(item);
  }
  const shoppingRows = shoppingMode === 'location'
    ? [...shoppingGroups].flatMap(([location, group]) => [{ heading: true, location, group }, ...group.map(item => ({ item }))])
    : shoppingItems.map(item => ({ item }));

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
    clearTimeout(toastTimerRef.current); setToast('');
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
        if (isCurrent(snapshot)) { setIsCopied(true); showToast('已複製邀請連結'); setTimeout(guard(snapshot, () => setIsCopied(false)), 2500); }
      } catch { if (isCurrent(snapshot)) { setShareLink(fullUrl); setShareMessage('無法自動複製，請手動選取並複製連結。'); } }
    } catch { if (isCurrent(snapshot)) setShareMessage('無法產生分享連結，請稍後重試。'); }
    finally { shareGeneratingRef.current = false; setShareGenerating(false); }
  };

  const totalDays = currentTrip ? getTripDays(currentTrip.start_date, currentTrip.end_date) : 1
  const todayDay = currentTrip ? getTripDayForDate(currentTrip.start_date, currentTrip.end_date) : null
  const getDisplayDate = (startDate, dayNumber) => { if (!startDate || dayNumber === 0) return ''; const date = new Date(startDate + 'T00:00:00'); date.setDate(date.getDate() + dayNumber - 1); return `${date.getMonth() + 1}/${date.getDate()}`; }
  const mobileItinerary = isMobileViewport && activeTab === 'itinerary';
  const dateLabel = day => day === 0 ? '願望清單' : `Day ${day} · ${getDisplayDate(currentTrip.start_date, day)}`;
  const toggleWishlist = () => {
    if (dragActiveRef.current) return;
    if (mobileItinerary && (browseDay === 0 || tabPageRef.current?.scrollTop <= 10)) {
      setBrowseDay(wishlistExpanded ? 1 : 0);
    }
    setWishlistExpanded(value => !value);
  };
  const syncBrowseDay = ({ currentTarget: list }) => {
    // Multiple short days can share the same bottom scroll position.
    if (jumpPosition.current === list.scrollTop) return;
    jumpPosition.current = null;
    const sections = list.querySelectorAll('.itinerary-day');
    if (!sections.length) return;
    const bottom = list.scrollHeight - list.clientHeight;
    if (bottom > 0 && list.scrollTop >= bottom - 1) {
      setBrowseDay(totalDays);
      return;
    }
    const edge = list.getBoundingClientRect().top + 10;
    let first = wishlistExpanded ? 0 : 1;
    let last = sections.length - 1;
    while (first < last) {
      const middle = Math.ceil((first + last) / 2);
      if (sections[middle].getBoundingClientRect().top <= edge) first = middle;
      else last = middle - 1;
    }
    setBrowseDay(first);
  };
  const jumpToDay = day => {
    const list = tabPageRef.current;
    if (mobileItinerary && list) {
      setDayPickerOpen(false);
      setBrowseDay(day);
      if (day === 0) setWishlistExpanded(true);
      const target = document.getElementById(`itinerary-day-${day}`);
      const top = target ? list.scrollTop + target.getBoundingClientRect().top - list.getBoundingClientRect().top - 8 : 0;
      list.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
      jumpPosition.current = list.scrollTop;
      return;
    }
    const target = document.getElementById(`itinerary-day-${day}`);
    if (!target) return;
    setBrowseDay(day);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const behavior = reduced ? 'auto' : 'smooth';
    const top = window.scrollY + target.getBoundingClientRect().top - (headerRef.current?.getBoundingClientRect().height || 0) - 8;
    window.scrollTo({ top: Math.max(0, top), behavior });
  };

  const handleCreateTrip = (e) => { e.preventDefault(); const snapshot = capture(); fetch(`${API_BASE}/trips`, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(newTripForm) }).then(guard(snapshot, () => { fetchTrips(); setNewTripForm(createNewTripForm()) })) }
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

  const resolveMap = async (id, url, pending_map_token, snapshot) => {
    const controller = new AbortController();
    const { signal } = controller;
    mapRequests.current.set(id, controller);
    const timer = setTimeout(() => controller.abort(), 5000);
    const endpoint = `${API_BASE}/items/${id}`;
    const send = (suffix, method, body) => fetch(endpoint + suffix, {
      method, body: JSON.stringify(body), headers: getAuthHeaders(), signal, localErrors: true,
    });
    try {
      const response = await send('/resolve-map', 'POST', { url, pending_map_token });
      if (!response.ok || signal.aborted) return;
      const result = await response.json();
      if (!isCurrent(snapshot) || signal.aborted || authClient.getToken() !== snapshot.token) return;
      if (typeof result.url !== 'string') return;
      const place = itineraryPlace(result.url);
      if (!place.map_url || place.short) return;
      const name = typeof result.name === 'string' ? result.name : place.content;
      if (!name || name === result.url) return;
      const saved = await send('', 'PUT', {
        content: name, expected_map_url: url, map_url: url, pending_map_token,
      });
      if (saved.ok && isCurrent(snapshot) && !signal.aborted) fetchItems(currentTrip.id);
    } catch {
      // The original URL is already saved and can be edited manually.
    } finally {
      clearTimeout(timer);
      mapRequests.current.delete(id);
    }
  };

  const handleAddItem = (e) => {
    e.preventDefault();
    if (!newItemForm.content.trim() || !canEdit) return;
    const snapshot = capture(true);
    const orderIndex = items.filter(i => i.day_number === selectedDay).length;
    const { short, ...place } = itineraryPlace(newItemForm.content);
    if ([...place.content].length > 100 && place.content !== place.map_url) {
      setRequestError('行程名稱最多 100 字，請縮短後再試。');
      return;
    }
    return runOnce('add-item', async () => {
      const response = await fetch(`${API_BASE}/items`, {
        method: 'POST', headers: getAuthHeaders(),
        body: JSON.stringify({ trip_id: currentTrip.id, day_number: selectedDay, order_index: orderIndex, ...newItemForm, ...place }),
      });
      if (!isCurrent(snapshot)) return;
      fetchItems(currentTrip.id);
      setAddSheetOpen(false);
      setNewItemForm({ content: '', start_time: '', memo: '' });
      showToast('已新增行程');
      if (short) {
        const { id, pending_map_token } = await response.json();
        if (id && isCurrent(snapshot) && authClient.getToken() === snapshot.token && currentTripRef.current?.role !== 'viewer') {
          resolveMap(String(id), place.map_url, pending_map_token, snapshot);
        }
      }
    });
  };
  const editItem = item => {
    mapRequests.current.get(String(item.id))?.abort();
    setEditingItemId(item.id);
    // A long unnamed URL is displayed as the title but stored only in the URL field.
    const content = item.content === item.map_url && item.content.length > 100 ? '' : item.content;
    setEditItemForm({ ...item, content });
  };
  const saveEditedItem = () => {
    if (!editItemForm.content.trim() && !editItemForm.map_url?.trim()) {
      setRequestError('請輸入行程名稱或保留地圖連結。');
      return;
    }
    const snapshot = capture(true);
    const { content, start_time, memo, map_url } = editItemForm;
    return runOnce(`item-${editingItemId}`, () => fetch(`${API_BASE}/items/${editingItemId}`, {
      method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify({ content, start_time, memo, map_url: map_url || '' }),
    }).then(guard(snapshot, () => {
      fetchItems(currentTrip.id);
      setEditingItemId(null);
      showToast('已儲存修改');
    })));
  };
  const deleteItem = (id) => { const key = `item-${id}`; if (!pendingRef.current.has(key) && window.confirm("確定要刪除這個景點嗎？")) { mapRequests.current.get(String(id))?.abort(); const snapshot = capture(true); return runOnce(key, () => fetch(`${API_BASE}/items/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => { fetchItems(currentTrip.id); showToast('已刪除'); }))); } }

  const compressImage = (file) => { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error('invalid_image')); reader.readAsDataURL(file); reader.onload = (event) => { const img = new Image(); img.onerror = () => reject(new Error('invalid_image')); img.onload = () => { const MAX_WIDTH = 800; const ratio = MAX_WIDTH / img.width; const canvas = document.createElement('canvas'); canvas.width = MAX_WIDTH; canvas.height = img.height * ratio; const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, canvas.width, canvas.height); canvas.toBlob((blob) => { if (blob) resolve(new File([blob], file.name, { type: 'image/jpeg' })); else reject(new Error('invalid_image')); }, 'image/jpeg', 0.7); }; img.src = event.target.result; }; }); };

  const handleAddShop = (e) => { e.preventDefault(); if (!newShopForm.name.trim()) return; const snapshot = capture(true); return runOnce('add-shop', async () => { const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('name', newShopForm.name); formData.append('location', newShopForm.location); if (newShopForm.item_image) { const compressed = await compressImage(newShopForm.item_image); if (!isCurrent(snapshot)) return; formData.append('item_image', compressed); } await fetch(`${API_BASE}/shopping`, { method: 'POST', headers: getAuthHeaders(true), body: formData }); if (!isCurrent(snapshot)) return; fetchShopping(currentTrip.id); setAddSheetOpen(false); setNewShopForm({ name: '', location: '', item_image: null }); const input = document.getElementById('shop-upload'); if (input) input.value = ''; showToast('已新增購物項目'); }); }
  const toggleBoughtStatus = (item) => { if (!canEdit || pendingRef.current.has(`shop-${item.id}`)) return; const snapshot = capture(true); setShoppingItems(previous => previous.map(entry => entry.id === item.id ? { ...entry, is_bought: !item.is_bought } : entry)); return runOnce(`shop-${item.id}`, async () => { try { await fetch(`${API_BASE}/shopping/${item.id}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify({ is_bought: !item.is_bought }) }); if (isCurrent(snapshot)) fetchShopping(currentTrip.id); } catch (error) { if (isCurrent(snapshot)) setShoppingItems(previous => previous.map(entry => entry.id === item.id ? { ...entry, is_bought: item.is_bought } : entry)); throw error; } }); }
  const saveEditedShop = () => { const snapshot = capture(true); return runOnce(`shop-${editingShopId}`, () => fetch(`${API_BASE}/shopping/${editingShopId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(editShopForm) }).then(guard(snapshot, () => { fetchShopping(currentTrip.id); setEditingShopId(null); showToast('已儲存修改'); }))); }
  const deleteShopItem = (id) => { const key = `shop-${id}`; if (!pendingRef.current.has(key) && window.confirm("確定刪除這項物品嗎？")) { const snapshot = capture(true); return runOnce(key, () => fetch(`${API_BASE}/shopping/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => { fetchShopping(currentTrip.id); showToast('已刪除'); }))); } }

  const handleAIScan = async (e) => {
    const input = e.target; const file = input.files[0];
    if (!file || isScanning || pendingRef.current.has('scan')) return;
    const marker = {}; const controller = new AbortController();
    scanAbortRef.current = controller; pendingRef.current.set('scan', marker);
    const snapshot = capture(true); const scan = ++lifecycleRef.current.scan;
    const valid = () => isCurrent(snapshot) && lifecycleRef.current.scan === scan;
    let timer;
    let timedOut = false;
    const scanReceipt = async () => {
      const compressed = await compressImage(file);
      controller.signal.throwIfAborted();
      if (!valid()) return;
      const formData = new FormData(); formData.append('receipt_image', compressed);
      const res = await fetch(`${API_BASE}/scan-receipt`, { method: 'POST', headers: getAuthHeaders(true), body: formData, signal: controller.signal });
      return res.json();
    };
    setIsScanning(true);
    try {
      // The shared login refresh and canvas encoding may outlive the fetch signal.
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(controller.signal.reason);
        }, 60000);
      });
      const aiData = await Promise.race([scanReceipt(), deadline]);
      if (!valid()) return;
      let autoDayNumber = newExpense.day_number;
      if (aiData.date) { const receiptDate = new Date(`${aiData.date}T00:00:00`); const recognizedDay = getTripDayForDate(currentTrip.start_date, currentTrip.end_date, receiptDate); if (recognizedDay) autoDayNumber = recognizedDay; }
      setReceiptModalData({ ...aiData, receipt_image: file, autoDayNumber }); setIsReceiptModalForPreview(true);
    } catch (err) {
      if (valid() && (timedOut || err.name !== 'AbortError')) {
        const messages = { 400: '圖片無效或過大，請換一張照片。', 422: '無法辨識收據，請換一張清晰照片或手動記帳。', 429: 'AI 服務額度不足或請求過多，請稍後再試。', 503: 'AI 服務、模型或金鑰暫時無法使用，請聯絡管理員或稍後再試。', 504: 'AI 辨識逾時，請稍後再試。' };
        alert(err.message === 'invalid_image' ? '圖片無效，請換一張照片。' : messages[timedOut ? 504 : err.status] || '無法連線或辨識收據，請稍後再試。');
      }
    } finally {
      clearTimeout(timer);
      if (pendingRef.current.get('scan') === marker) pendingRef.current.delete('scan');
      if (scanAbortRef.current === controller) scanAbortRef.current = null;
      if (valid()) { setIsScanning(false); input.value = ''; }
    }
  }
  const handleConfirmAIExpense = () => { const snapshot = capture(true); const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('amount', receiptModalData.amount); formData.append('currency', baseCurrency); formData.append('category', receiptModalData.category); formData.append('description', JSON.stringify(receiptModalData.receipt_details)); formData.append('day_number', receiptModalData.autoDayNumber); if (receiptModalData.receipt_image) formData.append('receipt_image', receiptModalData.receipt_image); return runOnce('add-expense', () => fetch(`${API_BASE}/expenses`, { method: 'POST', headers: getAuthHeaders(true), body: formData }).then(guard(snapshot, () => { fetchExpenses(currentTrip.id); setReceiptModalData(null); setAddSheetOpen(false); showToast('已新增記帳'); }))); }
  const handleAddExpense = (e) => { e.preventDefault(); if (!newExpense.amount || isScanning || pendingRef.current.has('scan')) return; const snapshot = capture(true); return runOnce('add-expense', async () => { const formData = new FormData(); formData.append('trip_id', currentTrip.id); formData.append('amount', newExpense.amount); formData.append('currency', baseCurrency); formData.append('category', newExpense.category); formData.append('description', newExpense.description); formData.append('day_number', newExpense.day_number); if (newExpense.receipt_image) { const compressed = await compressImage(newExpense.receipt_image); if (!isCurrent(snapshot)) return; formData.append('receipt_image', compressed); } await fetch(`${API_BASE}/expenses`, { method: 'POST', headers: getAuthHeaders(true), body: formData }); if (!isCurrent(snapshot)) return; fetchExpenses(currentTrip.id); setAddSheetOpen(false); setNewExpense({ amount: '', category: '飲食', description: '', day_number: newExpense.day_number, receipt_image: null }); const input = document.getElementById('receipt-upload'); if (input) input.value = ''; showToast('已新增記帳'); }); }
  const saveEditedExpense = () => { const snapshot = capture(true); return runOnce(`expense-${editingExpenseId}`, () => fetch(`${API_BASE}/expenses/${editingExpenseId}`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify(editExpenseForm) }).then(guard(snapshot, () => { fetchExpenses(currentTrip.id); setEditingExpenseId(null); showToast('已儲存修改'); }))); }
  const editExpense = exp => { setDetailExpense(null); setOpenSwipeId(null); setEditingExpenseId(exp.id); setEditExpenseForm(exp); };
  const deleteExpense = (id) => { const key = `expense-${id}`; if (canEdit && !pendingRef.current.has(key) && window.confirm("確定刪除這筆花費？")) { const snapshot = capture(true); return runOnce(key, () => fetch(`${API_BASE}/expenses/${id}`, { method: 'DELETE', headers: getAuthHeaders() }).then(guard(snapshot, () => { setDetailExpense(null); fetchExpenses(currentTrip.id); showToast('已刪除'); }))); } }

  const onDragEnd = (result) => {
    dragActiveRef.current = false;
    setDragActive(false);
    if (deferredItems.current) {
      const latest = deferredItems.current;
      deferredItems.current = null;
      setItems(latest);
      if (latest.length !== items.length || latest.some((item, i) =>
        item.id !== items[i].id || item.day_number !== items[i].day_number || item.order_index !== items[i].order_index)) return;
    }
    const { source, destination, draggableId } = result;
    if (!canEdit || !destination || reorderPending || result.reason === 'CANCEL') return;
    if (source.droppableId === destination.droppableId && source.index === destination.index) return;
    const snapshot = capture(true);
    const sourceDay = Number(source.droppableId.split('-')[1]);
    const targetDay = Number(destination.droppableId.split('-')[1]);
    const ordered = day => items.filter(item => item.day_number === day).sort((a, b) => a.order_index - b.order_index);
    const from = ordered(sourceDay);
    const [moved] = from.splice(source.index, 1);
    if (!moved || String(moved.id) !== draggableId) return;
    const to = sourceDay === targetDay ? from : ordered(targetDay);
    to.splice(destination.index, 0, moved);
    const positions = (rows, day) => rows.map(({ id }, order_index) => ({ id, day_number: day, order_index }));
    const payload = positions(from, sourceDay);
    if (from !== to) payload.push(...positions(to, targetDay));
    const changes = new Map(payload.map(row => [row.id, row]));
    itemsRequest.current++;
    setReorderPending(true);
    setItems(current => current.map(item => ({ ...item, ...changes.get(item.id) })));
    fetch(`${API_BASE}/items/reorder`, { method: 'PUT', headers: getAuthHeaders(), body: JSON.stringify({ reordered_items: payload }) })
      .catch(guard(snapshot, () => {
        const previous = new Map(items.map(item => [item.id, item]));
        setItems(current => current.map(item => {
          const prior = previous.get(item.id);
          return prior ? { ...item, day_number: prior.day_number, order_index: prior.order_index } : item;
        }));
      }))
      .finally(guard(snapshot, () => {
        setReorderPending(false);
        fetchItems(currentTrip.id);
      }));
  };

  const EXPENSE_CATEGORIES = [{ name: '飲食', icon: <Utensils aria-hidden="true" /> }, { name: '交通', icon: <Car aria-hidden="true" /> }, { name: '購物', icon: <ShoppingBag aria-hidden="true" /> }, { name: '住宿', icon: <Bed aria-hidden="true" /> }, { name: '其他', icon: <Ellipsis aria-hidden="true" /> }];
  const CURRENCY_OPTIONS = [{ code: 'JPY', label: 'JPY (日圓)' }, { code: 'CNY', label: 'CNY (人民幣)' }, { code: 'KRW', label: 'KRW (韓元)' }, { code: 'THB', label: 'THB (泰銖)' }, { code: 'USD', label: 'USD (美元)' }, { code: 'EUR', label: 'EUR (歐元)' }, { code: 'VND', label: 'VND (越南盾)' }, { code: 'TWD', label: 'TWD (台幣)' },];
  const receiptCurrency = receiptModalData?.currency || baseCurrency;
  const receiptSymbol = ['JPY', 'CNY'].includes(receiptCurrency) ? `${receiptCurrency} ¥` : `${receiptCurrency} `;

  const openAddSheet = () => {
    if (mobileItinerary) setSelectedDay(browseDay);
    setAddSheetOpen(true);
  };

  const filteredExpenses = (Array.isArray(expenses) ? (expenseFilterDay === -1 ? expenses : expenses.filter(exp => exp.day_number === expenseFilterDay)) : []).slice().sort((a, b) => a.day_number - b.day_number || Number(b.id) - Number(a.id));
  const totalTwdExpense = filteredExpenses.reduce((sum, exp) => sum + (Number(exp.twd_amount) || 0), 0);
  const formattedExpenseTotal = totalTwdExpense.toLocaleString();
  const expenseSummaryTitle = expenseFilterDay === -1 ? '旅程總花費'
    : expenseFilterDay === 0 ? '事前預約花費' : `Day ${expenseFilterDay} 花費`;
  const estimatedRates = filteredExpenses.some(exp => ['fallback', 'stale_cache'].includes(exp.rate_source));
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

  const showExpenseSummary = !['loading', 'error'].includes(loadStatus.expenses);
  const expenseSummaryButton = showExpenseSummary && (
    <button
      type="button"
      className="expense-summary-toggle toolbar-info"
      aria-expanded={expenseSummaryExpanded}
      aria-haspopup={isMobileViewport ? 'dialog' : undefined}
      aria-controls="expense-summary-details"
      onClick={() => setExpenseSummaryExpanded(value => !value)}
    >
      <span className="expense-summary-heading toolbar-heading">
        <strong>{expenseSummaryTitle}</strong>
        <span className="expense-total" style={isMobileViewport ? { '--total-length': formattedExpenseTotal.length } : undefined}>
          ≈ {formattedExpenseTotal} <small>TWD</small>
        </span>
        {!isMobileViewport && estimatedRates && <small>含估算匯率</small>}
      </span>
      {isMobileViewport || expenseSummaryExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
    </button>
  );
  const expenseSummaryDetails = (
    <div id="expense-summary-details" hidden={!expenseSummaryExpanded} className="expense-summary-details">
      {expenseSummaryExpanded && <>
        {isMobileViewport && <div className="expense-sheet-total">
          ≈ {formattedExpenseTotal} TWD{estimatedRates && <small>含估算匯率</small>}
        </div>}
        {expenseFilterDay !== -1 && <div className="expense-trip-total">旅程總支出 ≈ {tripTotalTwd.toLocaleString()} TWD{expenses.some(exp => ['fallback', 'stale_cache'].includes(exp.rate_source)) ? '（含估算匯率）' : ''}</div>}
        {!isMobileViewport && <div><strong>原始幣別</strong> {Object.keys(totalsByCurrency).length ? Object.entries(totalsByCurrency).map(([cur, amt]) => <span key={cur} className="expense-summary-currency">{amt.toLocaleString()} {cur}</span>) : <span>0 {baseCurrency}</span>}</div>}
        {Object.keys(categoryTotals).length > 0 && <div className="expense-category-list" aria-label="消費分類統計">
          {EXPENSE_CATEGORIES.map(cat => {
            const totals = categoryTotals[cat.name];
            if (!totals) return null;
            const original = Object.entries(totals.currencies).map(([cur, amt]) => `${amt.toLocaleString()} ${cur}`).join('、');
            return <div key={cat.name} className="expense-category-row">
              <strong>{cat.icon} {cat.name}</strong>
              {isMobileViewport ? <>
                <strong className="expense-category-twd">≈ {totals.twd.toLocaleString()} TWD</strong>
                <span className="expense-category-original">{original}</span>
              </> : <span>{original} · ≈ {totals.twd.toLocaleString()} TWD</span>}
            </div>;
          })}
        </div>}
        {isMobileViewport && <div className="expense-currency-list">
          <strong>原幣金額</strong>
          {Object.entries(Object.keys(totalsByCurrency).length ? totalsByCurrency : { [baseCurrency]: 0 }).map(([cur, amt]) => (
            <div key={cur} className="expense-summary-currency">
              <span>{cur}</span>
              <span>{amt.toLocaleString()}</span>
            </div>
          ))}
        </div>}
      </>}
    </div>
  );

  const getTabStyle = (tabName) => ({ padding: '8px 14px', backgroundColor: activeTab === tabName ? (tabName === 'itinerary' ? '#e6fffa' : tabName === 'shopping' ? '#ebf8ff' : '#fff5f5') : 'transparent', color: activeTab === tabName ? (tabName === 'itinerary' ? '#319795' : tabName === 'shopping' ? '#2b6cb0' : '#e53e3e') : '#718096', border: 'none', borderRadius: '20px', cursor: 'pointer', fontWeight: 600, outline: 'none', fontSize: '16px', transition: 'background 0.2s' });

  const renderDayColumn = (day, title = null) => {
    const dayItems = items.filter(item => item.day_number === day).sort((a, b) => a.order_index - b.order_index);
    const isWishlist = day === 0;
    return (
      <div key={`day-container-${day}`} id={day > 0 ? `itinerary-day-${day}` : undefined} className={isWishlist ? 'itinerary-day itinerary-wishlist' : 'itinerary-day'}>
        {isWishlist ? <button type="button" className="wishlist-toggle" aria-expanded={wishlistExpanded} aria-controls="wishlist-items" disabled={dragActive} onClick={toggleWishlist}>
          <span><Bookmark aria-hidden="true" /> 願望清單 {dayItems.length}</span>{wishlistExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </button> : <div className="day-section-header">
          <span className="day-section-title" style={{ color: '#4a5568' }}>{title || `Day ${day} (${getDisplayDate(currentTrip.start_date, day)})`}{day === todayDay && <span className="today-badge">今天</span>}</span>
            <button className="day-section-total" onClick={() => { changeTab('expenses'); setExpenseFilterDay(day); }}><Wallet aria-hidden="true" /> {getDailyTotalTwdExpense(day).toLocaleString()} TWD</button>
        </div>}
        <div id={isWishlist ? 'wishlist-items' : undefined} hidden={isWishlist && !wishlistExpanded} className={isWishlist ? 'wishlist-content' : undefined}>
        <Droppable droppableId={`day-${day}`} isDropDisabled={isWishlist && !wishlistExpanded}>
          {(provided, snapshot) => (
            <div {...provided.droppableProps} ref={provided.innerRef} style={{ minHeight: '50px', borderRadius: '12px', transition: 'background-color 0.2s', backgroundColor: snapshot.isDraggingOver ? '#cbd5e0' : 'transparent' }}>
              {dayItems.length === 0 && <div style={{ textAlign: 'center', color: '#a0aec0', padding: '8px 0', border: isWishlist ? 'none' : '2px dashed #cbd5e0', borderRadius: '12px', fontSize: '14px', margin: isWishlist ? '0' : '5px 0' }}>{isWishlist ? '願望清單目前沒有項目。' : '還沒排行程喔！'}</div>}
              {dayItems.map((item, index) => {
                const link = mapLink(item.map_url);
                return (
                  <Draggable key={item.id} draggableId={String(item.id)} index={index} isDragDisabled={!canEdit || editingItemId === item.id || reorderPending}>
                    {(p, dragSnapshot) => (
                      <div
                        ref={p.innerRef}
                        {...p.draggableProps}
                        style={{
                          ...p.draggableProps.style,
                          boxShadow: dragSnapshot.isDragging ? '0 8px 20px #253b5026' : undefined,
                          borderRadius: '10px',
                          background: dragSnapshot.isDragging ? '#fff' : undefined,
                          transform: p.draggableProps.style?.transform
                            ? p.draggableProps.style.transform.replace(/translate\((.*?),/, 'translate(0px,')
                            : 'none',
                        }}
                      >
                        {editingItemId === item.id && canEdit ? (
                          <div style={{ padding: '16px', margin: '0 0 10px 0', backgroundColor: '#ffffff', borderRadius: '10px', boxShadow: '0 2px 4px rgba(0,0,0,0.05)', border: '1px solid #dce6e9', boxSizing: 'border-box' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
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
                          <div className="itinerary-row">
                            <div className="itinerary-time" {...p.dragHandleProps} aria-label={p.dragHandleProps ? `拖曳排序：${item.content}，${item.start_time || '未設定時間'}` : undefined}>
                              <span>{item.start_time || '—'}</span><span className="itinerary-time-dot" aria-hidden="true" />
                            </div>
                            <SwipeableItem
                              canEdit={canEdit}
                              itinerary
                              suspendSwipe={dragSnapshot.isDragging}
                              onEdit={() => editItem(item)}
                              onDelete={() => deleteItem(item.id)}
                              isOpen={openSwipeId === `item-${item.id}`}
                              onOpen={() => setOpenSwipeId(`item-${item.id}`)}
                              onClose={() => setOpenSwipeId(null)}
                            >
                              <div className="itinerary-card">
                                <div className="itinerary-card-content">
                                  <strong className="itinerary-card-title">{item.content}</strong>
                                  {item.memo?.trim() && <ItineraryNote memo={item.memo} expanded={Boolean(expandedNotes[item.id])} onToggle={() => setExpandedNotes(previous => ({ ...previous, [item.id]: !previous[item.id] }))} />}
                                </div>

                                {link && (
                                  <a
                                    href={link.href}
                                    aria-label={mapLabel(link, item.content)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onTouchStart={(e) => e.stopPropagation()}
                                    className="itinerary-map-link"
                                  >
                                    <MapPin aria-hidden="true" />
                                  </a>
                                )}

                              </div>
                            </SwipeableItem>
                          </div>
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

  if (!currentTrip && shortcutOpen) {
    return <IOSShortcut trips={trips} apiBase={API_BASE} onBack={() => setShortcutOpen(false)} />;
  }

  if (!currentTrip && translationOpen) {
    return <TranslationPage session={translation} onBack={() => setTranslationOpen(false)} />;
  }

  if (!currentTrip) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f0f4f8', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', fontFamily: '"Segoe UI", sans-serif' }}>
        <div style={{ width: '100%', maxWidth: '600px', backgroundColor: '#ffffff', padding: '30px', borderRadius: '16px', boxShadow: '0 10px 30px rgba(0,0,0,0.05)', boxSizing: 'border-box' }}>

          {requestError && <div role="alert">{requestError} <button type="button" onClick={() => setRequestError('')}>關閉</button></div>}

          <div className="lobby-heading">
            <h1><Plane aria-hidden="true" /> 旅遊大廳</h1>
            <button onClick={handleLogout} style={{ padding: '8px 16px', backgroundColor: '#f56565', color: 'white', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: 600, fontSize: '15px' }}>登出</button>
          </div>

          <div className="lobby-features">
            <button onClick={() => setTranslationOpen(true)}>
              <Languages aria-hidden="true" /> 旅行翻譯
              {translation.busy && <span role="status">翻譯中…</span>}
              {!translation.busy && translation.data && <span>查看結果</span>}
            </button>
            <button onClick={() => setShortcutOpen(true)}>
              <Smartphone aria-hidden="true" /> iOS 捷徑
            </button>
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
          {lobbyStatus === 'loading' && <LoadingSkeleton kind="lobby" />}
          {lobbyStatus === 'error' && <div role="alert">無法載入旅程。<button type="button" onClick={() => { setLobbyStatus('loading'); fetchTrips(); }}>重試</button></div>}
          {lobbyStatus === 'empty' && <div className="empty-state">目前沒有旅程。</div>}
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
    <div className="trip-view" style={{ backgroundColor: '#f0f4f8', fontFamily: '"Segoe UI", sans-serif', position: 'relative' }}>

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
            {isReceiptModalForPreview && requestError && <div role="alert" style={{ padding: '12px', color: '#c53030' }}>{requestError}</div>}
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
              <h3 style={{ margin: 0, fontSize: '1.2em', fontWeight: 600 }}>{isReceiptModalForPreview ? '辨識完成，請確認資料' : '收據說明'}</h3>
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

      {detailExpense && <ExpenseDetail expense={detailExpense} trip={currentTrip} canEdit={canEdit} token={token} baseUrl={BASE_URL} error={requestError} suspended={Boolean(receiptModalData)} onClose={() => setDetailExpense(null)} onEdit={() => editExpense(detailExpense)} onDelete={() => deleteExpense(detailExpense.id)} onEnlarge={() => { setReceiptModalData({ image_url: detailExpense.image_url }); setIsReceiptModalForPreview(false); }} />}

      {/* 頂部導覽列 */}
      <div ref={headerRef} style={{ backgroundColor: '#ffffff', padding: '15px 20px', boxShadow: '0 2px 15px rgba(0,0,0,0.05)', position: 'sticky', top: 0, zIndex: 10, boxSizing: 'border-box' }}>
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

          <div role="status" style={{ textAlign: 'center', color: '#718096', fontSize: '0.8em', marginBottom: '8px' }}><span className={`sync-dot ${socketState}`} aria-label={socketState === 'connected' ? '已連線' : socketState === 'connecting' ? '重新連線中' : '未連線'} /> {syncStatus}</div>
          <div className="desktop-tabs" style={{ justifyContent: 'center', gap: '10px' }}>
            <button onClick={() => changeTab('itinerary')} style={getTabStyle('itinerary')}>行程看板</button>
            <button onClick={() => changeTab('shopping')} style={getTabStyle('shopping')}>購物清單</button>
            <button onClick={() => changeTab('expenses')} style={getTabStyle('expenses')}>記帳本</button>
          </div>
          {activeTab === 'itinerary' && !mobileItinerary && <DayNavigation totalDays={totalDays} selected={Math.max(1, browseDay)} today={todayDay} dateLabel={dateLabel} onSelect={jumpToDay} />}

        </div>
      </div>

      <div ref={tabPageRef}
        onScroll={mobileItinerary ? syncBrowseDay : undefined}
        onTouchStartCapture={event => { pendingTouch.current = Boolean(event.target.closest('.itinerary-row')); }}
        onTouchEndCapture={() => { pendingTouch.current = false; }}
        onTouchCancelCapture={() => { pendingTouch.current = false; }}
        className={`tab-page ${activeTab === 'expenses' ? 'expense-page' : activeTab + '-page'}`}>
        <div className="tab-page-content">

        {/* ================= 行程分頁 ================= */}
        {activeTab === 'itinerary' && (
          <>
            {canEdit && (
              <AddSheet open={addSheetOpen} onClose={() => setAddSheetOpen(false)} title="新增行程" error={requestError} suspended={Boolean(receiptModalData)}><form onSubmit={handleAddItem} style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '30px', backgroundColor: '#ffffff', padding: '20px', borderRadius: '12px', boxShadow: '0 4px 6px rgba(0,0,0,0.02)', boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', gap: '10px' }} className="itinerary-date-time">
                  <select aria-label="行程日期" value={selectedDay} onChange={e => setSelectedDay(Number(e.target.value))} style={{ padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', fontWeight: 600, color: '#2d3748', backgroundColor: '#f8fafc', flex: '1 1 100px', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }}><option value={0}>願望清單</option>{Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>第 {day} 天</option>))}</select>
                  <div style={{ display: 'flex', alignItems: 'center', backgroundColor: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0 6px', flex: '1 1 120px', boxSizing: 'border-box' }}><Clock3 aria-hidden="true" /><input type="time" aria-label="行程時間" value={newItemForm.start_time} onChange={e => setNewItemForm({ ...newItemForm, start_time: e.target.value })} style={{ border: 'none', outline: 'none', padding: '12px 5px', width: '100%', backgroundColor: 'transparent', fontSize: '16px', boxSizing: 'border-box' }} /></div>
                </div>
                <input type="text" placeholder="輸入景點名稱或 Google Maps 連結" value={newItemForm.content} onChange={e => setNewItemForm({ ...newItemForm, content: e.target.value })} required style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                <ItineraryMemo value={newItemForm.memo} onChange={e => setNewItemForm({ ...newItemForm, memo: e.target.value })} sheetOpen={addSheetOpen} />
                <button type="submit" style={{ padding: '12px', backgroundColor: '#38b2ac', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 600, fontSize: '16px', boxSizing: 'border-box', width: '100%' }}>＋ 加入</button>
              </form></AddSheet>
            )}
            {loadStatus.items === 'empty' && canEdit && <div className="empty-state empty-add-hint">尚無行程，點擊右下角＋新增。</div>}
            {loadStatus.items === 'loading' && <LoadingSkeleton kind="itinerary" />}
            {loadStatus.items === 'error' && <div role="alert">無法載入行程。<button type="button" onClick={() => { setLoadStatus(previous => ({ ...previous, items: 'loading' })); fetchItems(currentTrip.id); }}>重試</button></div>}
            {(loadStatus.items === 'success' || loadStatus.items === 'empty') &&
            <DragDropContext key={dragGeneration} sensors={itinerarySensors} enableDefaultSensors={false} onBeforeCapture={() => { dragActiveRef.current = true; setDragActive(true); setOpenSwipeId(null); }} onDragEnd={onDragEnd}>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {renderDayColumn(0, '願望清單')}
                {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => renderDayColumn(day))}
              </div>
            </DragDropContext>}
          </>
        )}

        {/* ================= 購物分頁 ================= */}
        {activeTab === 'shopping' && (
          <div style={{ backgroundColor: '#ffffff', padding: '25px', borderRadius: '16px', boxShadow: '0 10px 30px rgba(0,0,0,0.05)', boxSizing: 'border-box' }}>
            <h2 style={{ color: '#2c7a7b', marginTop: 0, fontWeight: 600 }}><ShoppingCart aria-hidden="true" /> 購物清單</h2>
            {!isMobileViewport && <>
              {shoppingItems.length > 0 && <div className="shopping-progress"><span>已購買 {boughtCount} / {shoppingItems.length}</span><progress aria-label="購物進度" value={boughtCount} max={shoppingItems.length} /></div>}
              <div className="shopping-mode" role="group" aria-label="購物清單顯示方式"><button type="button" aria-pressed={shoppingMode === 'general'} onClick={() => setShoppingMode('general')}>一般清單</button><button type="button" aria-pressed={shoppingMode === 'location'} onClick={() => setShoppingMode('location')}>依地點分組</button></div>
            </>}

            {canEdit && (
              <AddSheet open={addSheetOpen} onClose={() => setAddSheetOpen(false)} title="新增購物項目" error={requestError} suspended={Boolean(receiptModalData)}><form onSubmit={handleAddShop} style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '25px', background: '#f0f9ff', padding: '20px', borderRadius: '12px', border: '1px solid #bae3ff', boxSizing: 'border-box' }}>
                <input type="text" placeholder="想買什麼？ (如: 防曬乳)" value={newShopForm.name} onChange={e => setNewShopForm({ ...newShopForm, name: e.target.value })} required style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                <div className="shopping-extra-fields" hidden={!newShopForm.name.trim()}>
                <input type="text" placeholder="哪裡買？ (如: 機場免稅店)" value={newShopForm.location} onChange={e => setNewShopForm({ ...newShopForm, location: e.target.value })} style={{ width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid #cbd5e0', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }} />
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <label htmlFor="shop-upload" style={{ flex: '1 1 120px', padding: '12px', backgroundColor: newShopForm.item_image ? '#ebf8ff' : '#fff', color: newShopForm.item_image ? '#2b6cb0' : '#4a5568', borderRadius: '8px', border: newShopForm.item_image ? '1px solid #3182ce' : '1px dashed #cbd5e0', textAlign: 'center', cursor: 'pointer', fontWeight: 600, fontSize: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.2s', boxSizing: 'border-box' }}>{newShopForm.item_image ? <><Check aria-hidden="true" /> 已選圖片</> : <><ImageIcon aria-hidden="true" /> 選相片</>}</label>
                  <input id="shop-upload" className="visually-hidden-file" type="file" accept="image/*" onChange={e => setNewShopForm({ ...newShopForm, item_image: e.target.files[0] })} />
                  <button type="submit" style={{ flex: '1 1 120px', padding: '12px', backgroundColor: '#38b2ac', color: 'white', border: 'none', borderRadius: '8px', fontWeight: 600, outline: 'none', cursor: 'pointer', fontSize: '16px', boxSizing: 'border-box' }}>＋ 新增</button>
                </div>
                </div>
              </form></AddSheet>
            )}

            {loadStatus.shopping === 'loading' && <LoadingSkeleton kind="shopping" />}
            {loadStatus.shopping === 'error' && <div role="alert">無法載入購物清單。<button type="button" onClick={() => { setLoadStatus(previous => ({ ...previous, shopping: 'loading' })); fetchShopping(currentTrip.id); }}>重試</button></div>}
            <ul style={{ listStyle: 'none', padding: 0 }}>
              {shoppingRows.map(({ item, heading, location, group }) => heading ? <li key={`heading-${location === null ? 'unspecified' : `location-${location}`}`} className="shopping-group-heading"><strong>{location ?? '未指定地點'}</strong><span>已購買 {group.filter(entry => entry.is_bought).length} / {group.length}</span></li> : (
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
                            <strong style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', color: item.is_bought ? '#718096' : '#2d3748', fontSize: '1.05em', wordBreak: 'break-word' }}>{item.name}</strong>
                            {item.location && <span style={{ fontSize: '0.85em', color: '#718096', display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word', marginTop: '4px' }}><MapPin aria-hidden="true" /> {item.location}</span>}
                          </div>
                        </div>
                      </div>
                    </SwipeableItem>
                  )}
                </li>
              ))}
              {loadStatus.shopping === 'empty' && <li style={{ textAlign: 'center', color: '#a0aec0', padding: '20px 0' }}>清單空空的！{canEdit && <span className="empty-add-hint">點擊右下角＋新增購物項目</span>}</li>}
            </ul>
          </div>
        )}

        {/* ================= 記帳分頁 ================= */}
        {activeTab === 'expenses' && (
          <div className="expense-panel">
            {!isMobileViewport && showExpenseSummary && <section className="expense-summary">
              {expenseSummaryButton}
              {expenseSummaryDetails}
            </section>}

            <AddSheet open={addSheetOpen} onClose={closeAddSheet} title="新增記帳" error={requestError} suspended={Boolean(receiptModalData)}><label className="expense-currency-select">預設幣別：
              <select value={baseCurrency} onChange={e => setBaseCurrency(e.target.value)}>
                {CURRENCY_OPTIONS.map(cur => (<option key={cur.code} value={cur.code}>{cur.label}</option>))}
              </select>
            </label>

            {canEdit && (
              <>
                <div style={{ marginBottom: '15px' }}>
                  <label aria-busy={isScanning} style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '15px', backgroundColor: isScanning ? '#e2e8f0' : '#e6fffa', color: isScanning ? '#4a5568' : '#234e52', borderRadius: '12px', border: `2px dashed ${isScanning ? '#cbd5e0' : '#319795'}`, cursor: isScanning ? 'not-allowed' : 'pointer', fontWeight: 600, fontSize: '16px', transition: 'all 0.3s' }}>
                    {isScanning ? <span className="ai-scan-status" role="status" aria-live="polite"><span><Bot aria-hidden="true" /> AI 正在辨識收據。</span><small>正在擷取商品明細、金額及消費日期。</small><i aria-hidden="true" /></span> : <><Sparkles aria-hidden="true" /> AI 自動掃描發票</>}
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
                    <button type="submit" disabled={isScanning} style={{ flex: 1, padding: '12px', backgroundColor: '#f56565', color: 'white', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', outline: 'none', fontSize: '16px', boxSizing: 'border-box' }}>＋ 記一筆</button>
                  </div>
                </form>
              </>
            )}</AddSheet>

            <div className="expense-toolbar">
              <h3><ReceiptText aria-hidden="true" /> 收據紀錄</h3>
              <select aria-label="篩選記帳日期" value={expenseFilterDay} onChange={e => setExpenseFilterDay(Number(e.target.value))}>
                <option value={-1}>顯示全部天數</option>
                <option value={0}>事前預約 / 門票</option>
                {Array.from({ length: totalDays }, (_, i) => i + 1).map(day => (<option key={day} value={day}>Day {day} ({getDisplayDate(currentTrip.start_date, day)})</option>))}
              </select>
            </div>

            {loadStatus.expenses === 'loading' && <LoadingSkeleton kind="expenses" />}
            {loadStatus.expenses === 'error' && <div role="alert">無法載入收據。<button type="button" onClick={() => { setLoadStatus(previous => ({ ...previous, expenses: 'loading' })); fetchExpenses(currentTrip.id); }}>重試</button></div>}
            <ul ref={expenseListRef} className="expense-list">
              {filteredExpenses.map((exp, index) => {
                const parsed = parseReceiptDescription(exp.description);
                const { details } = parsed;
                const category = EXPENSE_CATEGORIES.find(c => c.name === exp.category);
                const title = receiptTitle(exp, { compact: true, parsed });
                return (
                  <li key={exp.id}>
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
                        onEdit={() => editExpense(exp)}
                        onDelete={() => deleteExpense(exp.id)}
                        isOpen={openSwipeId === `exp-${exp.id}`}
                        onOpen={() => setOpenSwipeId(`exp-${exp.id}`)}
                        onClose={() => setOpenSwipeId(null)}
                      >
                        <button type="button" className="expense-row" onClick={() => { setRequestError(''); setDetailExpense(exp); }}>
                          <span className="expense-icon" role="img" aria-label={exp.category || '其他'}>
                            {category?.icon || <Ellipsis aria-hidden="true" />}
                          </span>
                          <span className="expense-copy">
                            <strong className="expense-title">{title}</strong>
                            {(details?.items.length > 0 || exp.image_url) && (
                              <span className="expense-meta">
                                {details?.items.length > 0 && <span>{details.items.length} 項明細</span>}
                                {exp.image_url && <ImageIcon aria-label="附有照片" />}
                              </span>
                            )}
                          </span>
                          <span className="expense-amount"><strong>{Number(exp.amount).toLocaleString()} <small>{exp.currency || 'JPY'}</small></strong><span>≈ {exp.twd_amount != null ? Number(exp.twd_amount).toLocaleString() : '---'} TWD</span></span>
                          <ChevronRight className="expense-chevron" aria-hidden="true" />
                        </button>
                      </SwipeableItem>
                    )}
                  </li>
                )
              })}
            </ul>
            {(loadStatus.expenses === 'success' || loadStatus.expenses === 'empty') && filteredExpenses.length === 0 && <div className="empty-state">尚無收據紀錄。{canEdit && <span className="empty-add-hint">點擊右下角＋新增記帳</span>}</div>}
            {isMobileViewport && showExpenseSummary && <AddSheet
              open={expenseSummaryExpanded}
              onClose={() => setExpenseSummaryExpanded(false)}
              title={expenseSummaryTitle}
              closeLabel="關閉花費統計"
            >
              {expenseSummaryDetails}
            </AddSheet>}
          </div>
        )}
        </div>
      </div>
      {isMobileViewport && <MobileToolbar tab={activeTab} onAdd={canEdit ? openAddSheet : undefined}>
        {activeTab === 'expenses' && expenseSummaryButton}
        {activeTab === 'shopping' && <ShoppingProgress bought={boughtCount} total={shoppingItems.length}
          mode={shoppingMode} onChange={setShoppingMode} />}
        {mobileItinerary && (loadStatus.items === 'success' || loadStatus.items === 'empty') &&
          <button type="button" className="toolbar-info itinerary-date-picker" aria-haspopup="dialog" aria-expanded={dayPickerOpen}
            disabled={dragActive} onClick={() => setDayPickerOpen(true)}>
            <span className="toolbar-heading">
              <strong>行程日期</strong>
              <span className="toolbar-value">{dateLabel(browseDay)}</span>
            </span>
            <ChevronUp aria-hidden="true" />
          </button>}
      </MobileToolbar>}
      {mobileItinerary && dayPickerOpen && <AddSheet open title="選擇日期" closeLabel="關閉日期選擇" onClose={() => setDayPickerOpen(false)}>
        <DayNavigation mobile totalDays={totalDays} selected={browseDay} today={todayDay}
          dateLabel={dateLabel} onSelect={jumpToDay} />
      </AddSheet>}
      <div className="success-toast" role="status" aria-live="polite">{toast && <span>{toast}</span>}</div>
      <nav className="mobile-tabs" aria-label="行程頁面導覽">
        <button type="button" className={activeTab === 'itinerary' ? 'active itinerary' : ''} aria-current={activeTab === 'itinerary' ? 'page' : undefined} onClick={() => changeTab('itinerary')}><CalendarDays aria-hidden="true" /><span>行程</span></button>
        <button type="button" className={activeTab === 'shopping' ? 'active shopping' : ''} aria-current={activeTab === 'shopping' ? 'page' : undefined} onClick={() => changeTab('shopping')}><ShoppingCart aria-hidden="true" /><span>購物</span></button>
        <button type="button" className={activeTab === 'expenses' ? 'active expenses' : ''} aria-current={activeTab === 'expenses' ? 'page' : undefined} onClick={() => changeTab('expenses')}><Wallet aria-hidden="true" /><span>記帳</span></button>
      </nav>
    </div>
  )
}
export default App
