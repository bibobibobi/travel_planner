import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { LogOut, Pencil, Trash2 } from 'lucide-react';

export default function SwipeableItem({ children, onEdit, onDelete, canEdit, isOpen, onOpen, onClose, showEdit = true, deleteLabel = '刪除', suspendSwipe = false, itinerary = false }) {
    const [translateX, setTranslateX] = useState(0);
    const [isDragging, setIsDragging] = useState(false);
    const startXRef = useRef(0);
    const startYRef = useRef(0);
    const trackingRef = useRef(false);
    const currentTranslateXRef = useRef(0);
    const latestXRef = useRef(0);
    const actionsRef = useRef(null);
    const foregroundRef = useRef(null);
    const actionsOpen = Boolean(isOpen && canEdit);

    const restoreActionFocus = () => {
        if (actionsRef.current?.contains(document.activeElement)) {
            foregroundRef.current?.focus({ preventScroll: true });
        }
    };

    useLayoutEffect(() => {
        const actions = actionsRef.current;
        const foreground = foregroundRef.current;
        if (!actions) return undefined;
        if (!actionsOpen) restoreActionFocus();
        actions.inert = !actionsOpen;
        actions.setAttribute('aria-hidden', String(!actionsOpen));
        return () => {
            if (actions.contains(document.activeElement)) foreground?.focus({ preventScroll: true });
        };
    }, [actionsOpen]);

    // 新增：用來記錄本次動作究竟是「單純點擊」還是「拖曳滑動」
    const wasDraggedRef = useRef(false);

    const MAX_SWIPE = showEdit ? -100 : -50;

    useEffect(() => {
        if ((!isOpen || !canEdit) && !isDragging) {
            // The parent can close this controlled item asynchronously.
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setTranslateX(0);
        }
    }, [isOpen, isDragging, canEdit]);

    useLayoutEffect(() => {
        if (!suspendSwipe && canEdit) return;
        trackingRef.current = false;
        wasDraggedRef.current = suspendSwipe;
        // DnD has taken ownership from the swipe recognizer.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setIsDragging(false);
        setTranslateX(0);
    }, [suspendSwipe, canEdit]);

    const handleStart = (clientX, clientY = 0) => {
        if (suspendSwipe) return;
        trackingRef.current = true;
        startXRef.current = clientX;
        startYRef.current = clientY;
        currentTranslateXRef.current = translateX;
        latestXRef.current = translateX;
        if (canEdit) setIsDragging(true);
        wasDraggedRef.current = false; // 每次開始動作時，先重置拖曳狀態
    };

    const cancelSwipe = () => {
        trackingRef.current = false;
        wasDraggedRef.current = true;
        setIsDragging(false);
        setTranslateX(currentTranslateXRef.current);
    };

    const handleMove = (clientX, clientY = 0) => {
        if (suspendSwipe || !trackingRef.current) return;
        const diff = clientX - startXRef.current;
        const vertical = Math.abs(clientY - startYRef.current);
        if (vertical > 5 && vertical > Math.abs(diff)) {
            cancelSwipe();
            return;
        }

        // 如果移動距離大於 5 像素，就認定這是一次拖曳滑動，而不是點擊
        if (Math.abs(diff) > 5 || Math.abs(clientY - startYRef.current) > 5) {
            wasDraggedRef.current = true;
        }

        if (!canEdit) return;

        let newX = currentTranslateXRef.current + diff;
        if (newX < MAX_SWIPE - 20) newX = MAX_SWIPE - 20;
        if (newX > 0) newX = 0;
        latestXRef.current = newX;
        setTranslateX(newX);
    };

    const handleEnd = () => {
        if (!trackingRef.current || suspendSwipe) return;
        trackingRef.current = false;
        if (!canEdit) return;
        setIsDragging(false);

        if (currentTranslateXRef.current === 0) {
            if (latestXRef.current < -30) {
                setTranslateX(MAX_SWIPE);
                if (onOpen) onOpen();
            } else {
                setTranslateX(0);
            }
        } else {
            if (latestXRef.current > MAX_SWIPE + 30) {
                setTranslateX(0);
                if (onClose) onClose();
            } else {
                setTranslateX(MAX_SWIPE);
            }
        }
    };

    // 新增：點擊事件防火牆
    const handleClickCapture = (e) => {
        // 情況 1：如果剛才發生過拖曳滑動，攔截點擊事件，不讓它傳到內層的 selectTrip
        if (wasDraggedRef.current) {
            wasDraggedRef.current = false;
            e.stopPropagation();
            e.preventDefault();
            return;
        }

        // 情況 2：如果卡片已經是滑開的狀態，此時點擊主要區域應該是想把它關起來，而不是點進去
        if (translateX !== 0) {
            e.stopPropagation();
            e.preventDefault();
            setTranslateX(0);
            if (onClose) onClose();
        }
    };

    const onTouchStart = (e) => { if (e.touches.length === 1) handleStart(e.touches[0].clientX, e.touches[0].clientY); else { trackingRef.current = false; wasDraggedRef.current = true; } };
    const onTouchMove = (e) => { if (e.touches.length === 1) handleMove(e.touches[0].clientX, e.touches[0].clientY); else { trackingRef.current = false; wasDraggedRef.current = true; } };
    const onTouchEnd = handleEnd;
    const onMouseDown = (e) => handleStart(e.clientX, e.clientY);
    const onMouseMove = (e) => handleMove(e.clientX, e.clientY);
    const onMouseUp = handleEnd;
    const onMouseLeave = handleEnd;

    const styles = {
        container: {
            position: 'relative',
            overflow: 'hidden',
            width: '100%',
            borderRadius: '10px',
            marginBottom: itinerary ? '0' : '10px',
            boxShadow: itinerary ? 'none' : '0 2px 4px rgba(0,0,0,0.05)',
        },
        backgroundLayer: {
            position: 'absolute',
            top: 0,
            right: 0,
            bottom: 0,
            width: `${Math.abs(MAX_SWIPE)}px`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-evenly',
            backgroundColor: '#f8fafc',
            borderLeft: '1px solid #e2e8f0',
            zIndex: 1,
        },
        foregroundLayer: {
            position: 'relative',
            zIndex: 2,
            backgroundColor: '#ffffff',
            transition: isDragging ? 'none' : 'transform 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)',
            transform: `translateX(${translateX}px)`,
            userSelect: 'none',
            borderRadius: itinerary ? '10px' : undefined,
            width: '100%',
            boxSizing: 'border-box',
        }
    };

    return (
        <div style={styles.container}>
            <div ref={actionsRef} style={styles.backgroundLayer}>
                {showEdit && (
                    <button aria-label="編輯" tabIndex={actionsOpen ? 0 : -1} onClick={() => { restoreActionFocus(); setTranslateX(0); if (onClose) onClose(); onEdit(); }} style={{ background: '#edf2f7', border: 'none', borderRadius: '6px', padding: '8px', minHeight: 0, cursor: 'pointer', fontSize: '0.9rem' }}><Pencil aria-hidden="true" /></button>
                )}
                <button aria-label={deleteLabel} tabIndex={actionsOpen ? 0 : -1} onClick={() => { restoreActionFocus(); setTranslateX(0); if (onClose) onClose(); onDelete(); }} style={{ background: '#fff5f5', color: '#c53030', border: 'none', borderRadius: '6px', padding: '8px', minHeight: 0, cursor: 'pointer', fontSize: '0.9rem' }}>{deleteLabel === '退出行程' ? <LogOut aria-hidden="true" /> : <Trash2 aria-hidden="true" />}</button>
            </div>
            <div
                ref={foregroundRef}
                tabIndex={-1}
                style={styles.foregroundLayer}
                onTouchStart={onTouchStart}
                onTouchMove={onTouchMove}
                onTouchEnd={onTouchEnd}
                onTouchCancel={() => { if (trackingRef.current && !suspendSwipe) cancelSwipe(); }}
                onMouseDown={onMouseDown}
                onMouseMove={onMouseMove}
                onMouseUp={onMouseUp}
                onMouseLeave={onMouseLeave}
                onKeyDown={() => { wasDraggedRef.current = false; }}
                onClickCapture={handleClickCapture} // 💡 在這裡綁定防火牆
            >
                {children}
            </div>
        </div>
    );
}
