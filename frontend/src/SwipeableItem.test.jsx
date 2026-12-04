// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SwipeableItem from './SwipeableItem';

afterEach(cleanup);

function Card({ canEdit = true, showEdit = true, onEdit = () => {}, onDelete = () => {}, onSelect = () => {} }) {
  const [open, setOpen] = useState(false);
  return <SwipeableItem canEdit={canEdit} showEdit={showEdit} isOpen={open}
    onOpen={() => setOpen(true)} onClose={() => setOpen(false)} onEdit={onEdit} onDelete={onDelete}>
    <div onClick={onSelect}>卡片內容</div>
  </SwipeableItem>;
}

describe('滑動操作', () => {
  it('垂直捲動不觸發點擊，下一次獨立點擊可操作', () => {
    const select = vi.fn(); render(<Card onSelect={select} />);
    const content = screen.getByText('卡片內容');
    const foreground = content.parentElement;
    fireEvent.touchStart(foreground, { touches: [{ clientX: 50, clientY: 20 }] });
    fireEvent.touchMove(foreground, { touches: [{ clientX: 50, clientY: 100 }] });
    fireEvent.touchEnd(foreground);
    fireEvent.click(content);
    expect(select).not.toHaveBeenCalled();
    fireEvent.touchStart(foreground, { touches: [{ clientX: 50, clientY: 20 }] });
    fireEvent.touchEnd(foreground);
    fireEvent.click(content);
    expect(select).toHaveBeenCalledOnce();
  });
  it('預設僅顯示完整卡片，滑開與滑回維持原本距離', () => {
    render(<Card />);
    const foreground = screen.getByText('卡片內容').parentElement;
    const container = foreground.parentElement;
    const background = foreground.previousElementSibling;
    expect(container.children).toHaveLength(2);
    expect(container.style.overflow).toBe('hidden');
    expect(background.style.position).toBe('absolute');
    expect(background.style.width).toBe('100px');
    expect(background.getAttribute('aria-hidden')).toBe('true');
    expect(foreground.style.transform).toBe('translateX(0px)');
    expect(screen.queryByRole('button', { name: '編輯' })).toBeNull();
    fireEvent.touchStart(foreground, { touches: [{ clientX: 150 }] });
    fireEvent.touchMove(foreground, { touches: [{ clientX: 50 }] });
    fireEvent.touchEnd(foreground);
    expect(foreground.style.transform).toBe('translateX(-100px)');
    expect(screen.getAllByRole('button', { name: '編輯' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '刪除' })).toHaveLength(1);
    fireEvent.touchStart(foreground, { touches: [{ clientX: 50 }] });
    fireEvent.touchMove(foreground, { touches: [{ clientX: 150 }] });
    fireEvent.touchEnd(foreground);
    expect(foreground.style.transform).toBe('translateX(0px)');
    expect(background.getAttribute('aria-hidden')).toBe('true');
  });

  it('滑鼠滑開後可執行操作，拖動不觸發卡片點擊', () => {
    const edit = vi.fn(); const select = vi.fn();
    render(<Card onEdit={edit} onSelect={select} />);
    const content = screen.getByText('卡片內容');
    const foreground = content.parentElement;
    fireEvent.mouseDown(foreground, { clientX: 150 });
    fireEvent.mouseMove(foreground, { clientX: 50 });
    fireEvent.mouseUp(foreground);
    fireEvent.click(content);
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    expect(edit).toHaveBeenCalledOnce();
    expect(foreground.style.transform).toBe('translateX(0px)');
  });

  it('關閉操作區前先移走焦點，確認取消後不留在隱藏區', () => {
    const onDelete = vi.fn();
    render(<Card onDelete={onDelete} />);
    const foreground = screen.getByText('卡片內容').parentElement;
    const actions = foreground.previousElementSibling;
    fireEvent.mouseDown(foreground, { clientX: 150 });
    fireEvent.mouseMove(foreground, { clientX: 50 });
    fireEvent.mouseUp(foreground);
    const button = screen.getByRole('button', { name: '刪除' });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(onDelete).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(foreground);
    expect(actions.getAttribute('aria-hidden')).toBe('true');
    expect(actions.contains(document.activeElement)).toBe(false);
  });

  it('其他狀態關閉操作區時也會移走焦點', () => {
    const { rerender } = render(<SwipeableItem canEdit isOpen onEdit={() => {}} onDelete={() => {}}>卡片</SwipeableItem>);
    const button = screen.getByRole('button', { name: '刪除' });
    const actions = button.parentElement;
    button.focus();
    rerender(<SwipeableItem canEdit isOpen={false} onEdit={() => {}} onDelete={() => {}}>卡片</SwipeableItem>);
    expect(actions.getAttribute('aria-hidden')).toBe('true');
    expect(actions.contains(document.activeElement)).toBe(false);
  });

  it('權限被取消時隱藏操作區並移走焦點', () => {
    const { rerender } = render(<SwipeableItem canEdit isOpen onEdit={() => {}} onDelete={() => {}}>卡片</SwipeableItem>);
    const button = screen.getByRole('button', { name: '刪除' });
    const actions = button.parentElement;
    button.focus();
    rerender(<SwipeableItem canEdit={false} isOpen onEdit={() => {}} onDelete={() => {}}>卡片</SwipeableItem>);
    expect(actions.getAttribute('aria-hidden')).toBe('true');
    expect(actions.contains(document.activeElement)).toBe(false);
    expect(button.tabIndex).toBe(-1);
  });

  it('只有刪除操作時保持 50px 距離，無權限時無法滑開', () => {
    render(<Card showEdit={false} />);
    let foreground = screen.getByText('卡片內容').parentElement;
    expect(foreground.previousElementSibling.style.width).toBe('50px');
    fireEvent.mouseDown(foreground, { clientX: 100 });
    fireEvent.mouseMove(foreground, { clientX: 50 });
    fireEvent.mouseUp(foreground);
    expect(foreground.style.transform).toBe('translateX(-50px)');
    expect(screen.queryByRole('button', { name: '編輯' })).toBeNull();
    cleanup();
    render(<Card canEdit={false} />);
    foreground = screen.getByText('卡片內容').parentElement;
    fireEvent.mouseDown(foreground, { clientX: 100 });
    fireEvent.mouseMove(foreground, { clientX: 0 });
    fireEvent.mouseUp(foreground);
    expect(foreground.style.transform).toBe('translateX(0px)');
    expect(screen.queryByRole('button', { name: '刪除' })).toBeNull();
  });
});
