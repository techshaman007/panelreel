/**
 * @fileoverview Interactive Frame Editor stage for drawing, moving, resizing, reordering,
 * and annotating comic panel {@link BoundingBox} coordinates (`0..1000` normalized page space).
 * Includes per-panel camera motion overrides, dialogue editing, and single-step undo.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  ScanSearch,
  MessageSquarePlus,
  Loader2,
  ArrowRight,
  Undo2,
} from 'lucide-react';
import type {
  AspectRatio,
  BoundingBox,
  CameraMotionHint,
  ComicPage,
  ComicPanel,
  DialogueLine,
  ProcessingOverlayState,
  SpeakerAgeBracket,
  SpeakerGender,
} from '../types/comic';
import { ProcessingTheater } from './ProcessingTheater';

interface PanelEditorStageProps {
  pages: ComicPage[];
  aspectRatio: AspectRatio;
  selectedPageId: string | null;
  processingState: ProcessingOverlayState;
  onCancelProcessing: () => void;
  onSelectPage: (pageId: string) => void;
  onUpdatePagePanels: (pageId: string, panels: ComicPanel[]) => void;
  onAnalyzePage: (pageId: string) => Promise<void>;
  onContinueToVoices: () => void;
}

type HandleMode = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface DragState {
  panelId: string;
  mode: HandleMode;
  startX: number;
  startY: number;
  initialBox: BoundingBox;
  stageRect: DOMRect;
}

interface DrawDraftState {
  startNormX: number;
  startNormY: number;
  currNormX: number;
  currNormY: number;
  stageRect: DOMRect;
}

const MOTION_OPTIONS: Array<{ value: CameraMotionHint; label: string }> = [
  { value: 'spielberg_dolly_eyes', label: 'Spielberg Eyes Push-In' },
  { value: 'dramatic_zoom_in', label: 'Dramatic Zoom In' },
  { value: 'dutch_angle_tension', label: 'Dutch Angle Tension' },
  { value: 'hero_low_crane_up', label: 'Hero Low Crane Up' },
  { value: 'wide_reveal', label: 'Grand Vista Pullback' },
  { value: 'slow_pan_left', label: 'Slow Pan Left' },
  { value: 'slow_pan_right', label: 'Slow Pan Right' },
  { value: 'whip_pan_reveal', label: 'Whip-Pan Focus Shift' },
  { value: 'vertigo_dolly_swell', label: 'Vertigo Tension Swell' },
  { value: 'action_punch', label: 'Action Crash-Zoom + Shake' },
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

export const PanelEditorStage: React.FC<PanelEditorStageProps> = ({
  pages,
  aspectRatio,
  selectedPageId,
  processingState,
  onCancelProcessing,
  onSelectPage,
  onUpdatePagePanels,
  onAnalyzePage,
  onContinueToVoices,
}) => {
  const activePage = pages.find((p) => p.id === selectedPageId) ?? pages[0] ?? null;
  const [selectedPanelId, setSelectedPanelId] = useState<string | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [drawDraft, setDrawDraft] = useState<DrawDraftState | null>(null);
  const [undoStack, setUndoStack] = useState<ComicPanel[][]>([]);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setUndoStack([]);
  }, [activePage?.id]);

  const pushUndoSnapshot = useCallback((panels: ComicPanel[]) => {
    setUndoStack((prev) => [...prev.slice(-19), panels]);
  }, []);

  const handleUndo = useCallback(() => {
    if (!activePage || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    onUpdatePagePanels(activePage.id, previous);
  }, [activePage, onUpdatePagePanels, undoStack]);

  // Ctrl+Z / Cmd+Z undo shortcut in Frame Editor
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo]);

  useEffect(() => {
    if (!activePage) {
      setSelectedPanelId(null);
      return;
    }
    if (!activePage.panels.some((p) => p.id === selectedPanelId)) {
      setSelectedPanelId(activePage.panels[0]?.id ?? null);
    }
  }, [activePage, selectedPanelId]);

  useEffect(() => {
    if (!dragState || !activePage) return;

    const handlePointerMove = (e: PointerEvent) => {
      const dxNorm =
        ((e.clientX - dragState.stageRect.left - (dragState.startX - dragState.stageRect.left)) /
          dragState.stageRect.width) *
        1000;
      const dyNorm =
        ((e.clientY - dragState.stageRect.top - (dragState.startY - dragState.stageRect.top)) /
          dragState.stageRect.height) *
        1000;

      let [ymin, xmin, ymax, xmax] = dragState.initialBox;
      const minSize = 40;

      if (dragState.mode === 'move') {
        const w = xmax - xmin;
        const h = ymax - ymin;
        xmin = clamp(xmin + dxNorm, 0, 1000 - w);
        ymin = clamp(ymin + dyNorm, 0, 1000 - h);
        xmax = xmin + w;
        ymax = ymin + h;
      } else {
        if (dragState.mode.includes('n')) {
          ymin = clamp(ymin + dyNorm, 0, ymax - minSize);
        }
        if (dragState.mode.includes('s')) {
          ymax = clamp(ymax + dyNorm, ymin + minSize, 1000);
        }
        if (dragState.mode.includes('w')) {
          xmin = clamp(xmin + dxNorm, 0, xmax - minSize);
        }
        if (dragState.mode.includes('e')) {
          xmax = clamp(xmax + dxNorm, xmin + minSize, 1000);
        }
      }

      const nextPanels = activePage.panels.map((p) =>
        p.id === dragState.panelId
          ? { ...p, bounding_box: [ymin, xmin, ymax, xmax] as BoundingBox }
          : p
      );
      onUpdatePagePanels(activePage.id, nextPanels);
    };

    const handlePointerUp = () => {
      setDragState(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [dragState, activePage, onUpdatePagePanels]);

  // Handle rubberband click-and-drag drawing of a brand new panel on empty comic artwork
  useEffect(() => {
    if (!drawDraft || !activePage) return;

    const handleMove = (e: PointerEvent) => {
      const nx = clamp(((e.clientX - drawDraft.stageRect.left) / drawDraft.stageRect.width) * 1000, 0, 1000);
      const ny = clamp(((e.clientY - drawDraft.stageRect.top) / drawDraft.stageRect.height) * 1000, 0, 1000);
      setDrawDraft((prev) => (prev ? { ...prev, currNormX: nx, currNormY: ny } : null));
    };

    const handleUp = () => {
      setDrawDraft((current) => {
        if (!current) return null;
        const xmin = Math.min(current.startNormX, current.currNormX);
        const xmax = Math.max(current.startNormX, current.currNormX);
        const ymin = Math.min(current.startNormY, current.currNormY);
        const ymax = Math.max(current.startNormY, current.currNormY);
        if (xmax - xmin >= 40 && ymax - ymin >= 40) {
          pushUndoSnapshot(activePage.panels);
          const newPanel: ComicPanel = {
            id: `panel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            panel_order: activePage.panels.length + 1,
            bounding_box: [ymin, xmin, ymax, xmax],
            camera_focus_note: 'Custom drawn panel',
            camera_motion_hint: 'dramatic_zoom_in',
            holdDurationSec: 2.2,
            dialogue_sequence: [],
          };
          onUpdatePagePanels(activePage.id, [...activePage.panels, newPanel]);
          setSelectedPanelId(newPanel.id);
        }
        return null;
      });
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [activePage, drawDraft, onUpdatePagePanels, pushUndoSnapshot]);

  if (!activePage) {
    return (
      <div className="mx-auto max-w-[1440px] px-6 py-16 text-center">
        <p className="text-sm font-medium text-[#E5E7EB]">No comic pages loaded</p>
        <p className="mt-1 text-xs text-[#8C92A4]">
          Upload a multi-page PDF or load a sample in the Studio or Pages tab first.
        </p>
      </div>
    );
  }

  const selectedPanel = activePage.panels.find((p) => p.id === selectedPanelId) ?? null;

  const startDrag = (e: React.PointerEvent, panel: ComicPanel, mode: HandleMode) => {
    e.stopPropagation();
    e.preventDefault();
    if (!stageRef.current) return;
    pushUndoSnapshot(activePage.panels);
    setSelectedPanelId(panel.id);
    setDragState({
      panelId: panel.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      initialBox: [...panel.bounding_box] as BoundingBox,
      stageRect: stageRef.current.getBoundingClientRect(),
    });
  };

  const startStageDraw = (e: React.PointerEvent) => {
    if (!stageRef.current || e.button !== 0) return;
    const rect = stageRef.current.getBoundingClientRect();
    const nx = clamp(((e.clientX - rect.left) / rect.width) * 1000, 0, 1000);
    const ny = clamp(((e.clientY - rect.top) / rect.height) * 1000, 0, 1000);
    setDrawDraft({
      startNormX: nx,
      startNormY: ny,
      currNormX: nx,
      currNormY: ny,
      stageRect: rect,
    });
  };

  const handleAddManualPanel = () => {
    pushUndoSnapshot(activePage.panels);
    const idx = activePage.panels.length;
    const offset = (idx % 4) * 35;
    const newPanel: ComicPanel = {
      id: `panel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      panel_order: idx + 1,
      bounding_box: [
        clamp(80 + offset, 0, 620),
        clamp(80 + offset, 0, 560),
        clamp(420 + offset, 120, 960),
        clamp(520 + offset, 120, 960),
      ],
      camera_focus_note: 'Manual panel frame',
      camera_motion_hint: 'dramatic_zoom_in',
      holdDurationSec: 2.2,
      dialogue_sequence: [],
    };
    const next = [...activePage.panels, newPanel];
    onUpdatePagePanels(activePage.id, next);
    setSelectedPanelId(newPanel.id);
  };

  const handleDeletePanel = (panelId: string) => {
    pushUndoSnapshot(activePage.panels);
    const filtered = activePage.panels
      .filter((p) => p.id !== panelId)
      .map((p, i) => ({ ...p, panel_order: i + 1 }));
    onUpdatePagePanels(activePage.id, filtered);
    if (selectedPanelId === panelId) {
      setSelectedPanelId(filtered[0]?.id ?? null);
    }
  };

  const handleReorderPanel = (panelId: string, dir: -1 | 1) => {
    const idx = activePage.panels.findIndex((p) => p.id === panelId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= activePage.panels.length) return;
    pushUndoSnapshot(activePage.panels);
    const copy = [...activePage.panels];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    onUpdatePagePanels(
      activePage.id,
      copy.map((p, i) => ({ ...p, panel_order: i + 1 }))
    );
  };

  const handleUpdateCoord = (coordIdx: 0 | 1 | 2 | 3, value: number) => {
    if (!selectedPanel) return;
    const nextBox = [...selectedPanel.bounding_box] as BoundingBox;
    nextBox[coordIdx] = clamp(value, 0, 1000);
    if (nextBox[2] <= nextBox[0] + 20) nextBox[2] = Math.min(1000, nextBox[0] + 40);
    if (nextBox[3] <= nextBox[1] + 20) nextBox[3] = Math.min(1000, nextBox[1] + 40);
    onUpdatePagePanels(
      activePage.id,
      activePage.panels.map((p) => (p.id === selectedPanel.id ? { ...p, bounding_box: nextBox } : p))
    );
  };

  const handleUpdateMotion = (motion: CameraMotionHint) => {
    if (!selectedPanel) return;
    onUpdatePagePanels(
      activePage.id,
      activePage.panels.map((p) =>
        p.id === selectedPanel.id ? { ...p, camera_motion_hint: motion } : p
      )
    );
  };

  const handleUpdateDialogue = (lineId: string, patch: Partial<DialogueLine>) => {
    if (!selectedPanel) return;
    const nextPanels = activePage.panels.map((p) => {
      if (p.id !== selectedPanel.id) return p;
      return {
        ...p,
        dialogue_sequence: p.dialogue_sequence.map((d) =>
          d.id === lineId ? { ...d, ...patch } : d
        ),
      };
    });
    onUpdatePagePanels(activePage.id, nextPanels);
  };

  const handleAddDialogue = () => {
    if (!selectedPanel) return;
    const newLine: DialogueLine = {
      id: `line_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      speaker_name: 'Narrator',
      speaker_gender: 'neutral',
      speaker_age_bracket: 'middle_aged',
      speaker_visual_traits: 'Caption box',
      speaker_gender_tone: 'Neutral Narrator',
      text: '',
    };
    const nextPanels = activePage.panels.map((p) =>
      p.id === selectedPanel.id
        ? { ...p, dialogue_sequence: [...p.dialogue_sequence, newLine] }
        : p
    );
    onUpdatePagePanels(activePage.id, nextPanels);
  };

  const handleDeleteDialogue = (lineId: string) => {
    if (!selectedPanel) return;
    const nextPanels = activePage.panels.map((p) =>
      p.id === selectedPanel.id
        ? { ...p, dialogue_sequence: p.dialogue_sequence.filter((d) => d.id !== lineId) }
        : p
    );
    onUpdatePagePanels(activePage.id, nextPanels);
  };

  const handleMoveDialogue = (lineIdx: number, dir: -1 | 1) => {
    if (!selectedPanel) return;
    const target = lineIdx + dir;
    if (target < 0 || target >= selectedPanel.dialogue_sequence.length) return;
    const nextPanels = activePage.panels.map((p) => {
      if (p.id !== selectedPanel.id) return p;
      const copy = [...p.dialogue_sequence];
      const [item] = copy.splice(lineIdx, 1);
      copy.splice(target, 0, item);
      return { ...p, dialogue_sequence: copy };
    });
    onUpdatePagePanels(activePage.id, nextPanels);
  };

  const HANDLES: Array<{ mode: HandleMode; className: string }> = [
    { mode: 'nw', className: '-left-1.5 -top-1.5 cursor-nwse-resize' },
    { mode: 'n', className: 'left-1/2 -top-1.5 -translate-x-1/2 cursor-ns-resize' },
    { mode: 'ne', className: '-right-1.5 -top-1.5 cursor-nesw-resize' },
    { mode: 'e', className: '-right-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize' },
    { mode: 'se', className: '-right-1.5 -bottom-1.5 cursor-nwse-resize' },
    { mode: 's', className: 'left-1/2 -bottom-1.5 -translate-x-1/2 cursor-ns-resize' },
    { mode: 'sw', className: '-left-1.5 -bottom-1.5 cursor-nesw-resize' },
    { mode: 'w', className: '-left-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize' },
  ];

  return (
    <div className="mx-auto max-w-[1440px] px-6 py-6 space-y-5">
      {processingState.active && (
        <ProcessingTheater state={processingState} onCancel={onCancelProcessing} />
      )}

      {/* Top Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-display text-xl font-semibold text-white">
            Frame Editor & Choreography
          </h1>
          {pages.length > 1 && (
            <select
              aria-label="Select comic page"
              value={activePage.id}
              onChange={(e) => onSelectPage(e.target.value)}
              className="rounded-lg border border-white/[0.1] bg-[#14161B] px-3 py-1.5 text-xs font-medium text-[#E5E7EB] cursor-pointer"
            >
              {pages.map((p, idx) => (
                <option key={p.id} value={p.id}>
                  Page {idx + 1}: {p.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo last frame edit (Ctrl+Z)"
            className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-35 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Undo</span>
          </button>

          <button
            type="button"
            onClick={() => void onAnalyzePage(activePage.id)}
            disabled={activePage.status === 'analyzing'}
            className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] disabled:opacity-45 cursor-pointer whitespace-nowrap shrink-0"
          >
            {activePage.status === 'analyzing' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D99B43]" aria-hidden="true" />
            ) : (
              <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{activePage.status === 'analyzing' ? 'Directing...' : 'Auto-Detect Panels'}</span>
          </button>

          <button
            type="button"
            onClick={handleAddManualPanel}
            className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add Panel Box</span>
          </button>

          <button
            type="button"
            onClick={onContinueToVoices}
            className="flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] cursor-pointer whitespace-nowrap shrink-0"
          >
            <span>Back to Studio</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Split */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Interactive Bounding Box Canvas */}
        <div className="lg:col-span-7 flex flex-col items-center rounded-xl border border-white/[0.08] bg-[#0D0E12] p-4">
          <div className="mb-3 flex w-full items-center justify-between text-xs text-[#8C92A4]">
            <span>Drag boxes to move, pull handles to crop, or drag empty art to draw a new panel</span>
            <span className="font-mono tabular-nums shrink-0 ml-2">
              {activePage.panels.length} {activePage.panels.length === 1 ? 'panel' : 'panels'}
            </span>
          </div>

          <div
            ref={stageRef}
            onPointerDown={startStageDraw}
            className="relative inline-block max-h-[72vh] select-none overflow-hidden rounded-md border border-white/[0.1] bg-black cursor-crosshair"
            style={{
              aspectRatio: `${activePage.width} / ${activePage.height}`,
              width: 'min(100%, 580px)',
            }}
          >
            <img
              src={activePage.imageUrl}
              alt={activePage.name}
              referrerPolicy="no-referrer"
              draggable={false}
              className="block h-full w-full object-contain pointer-events-none"
            />

            {drawDraft && (
              <div
                style={{
                  top: `${Math.min(drawDraft.startNormY, drawDraft.currNormY) / 10}%`,
                  left: `${Math.min(drawDraft.startNormX, drawDraft.currNormX) / 10}%`,
                  height: `${Math.abs(drawDraft.currNormY - drawDraft.startNormY) / 10}%`,
                  width: `${Math.abs(drawDraft.currNormX - drawDraft.startNormX) / 10}%`,
                }}
                className="pointer-events-none absolute z-30 border-2 border-dashed border-[#D99B43] bg-[#D99B43]/15"
              />
            )}

            {activePage.panels.map((panel) => {
              const [ymin, xmin, ymax, xmax] = panel.bounding_box;
              const isSelected = panel.id === selectedPanelId;
              return (
                <div
                  key={panel.id}
                  onPointerDown={(e) => startDrag(e, panel, 'move')}
                  style={{
                    top: `${ymin / 10}%`,
                    left: `${xmin / 10}%`,
                    height: `${(ymax - ymin) / 10}%`,
                    width: `${(xmax - xmin) / 10}%`,
                  }}
                  className={`absolute transition-colors touch-none ${
                    isSelected
                      ? 'z-20 border-2 border-[#D99B43] bg-[#D99B43]/12 cursor-move'
                      : 'z-10 border border-white/70 bg-black/15 hover:border-[#D99B43] cursor-pointer'
                  }`}
                >
                  <span
                    className={`absolute left-1 top-1 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums rounded-sm ${
                      isSelected
                        ? 'bg-[#D99B43] text-[#09090B]'
                        : 'bg-black/85 text-white'
                    }`}
                  >
                    #{panel.panel_order}
                  </span>

                  {isSelected &&
                    HANDLES.map((h) => (
                      <div
                        key={h.mode}
                        onPointerDown={(e) => startDrag(e, panel, h.mode)}
                        className={`absolute h-3 w-3 rounded-[2px] border border-[#09090B] bg-white ${h.className}`}
                      />
                    ))}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Inspector */}
        <div className="lg:col-span-5 space-y-5">
          {/* Reading Order */}
          <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-white">
                Shot Sequence
              </h2>
              <span className="text-xs text-[#8C92A4]">Select or reorder frames</span>
            </div>

            {activePage.panels.length === 0 ? (
              <p className="text-xs text-[#8C92A4] py-3">
                No panels detected yet. Click "Auto-Detect Panels" or "Add Panel Box".
              </p>
            ) : (
              <div className="divide-y divide-white/[0.06] max-h-44 overflow-y-auto">
                {activePage.panels.map((panel, idx) => {
                  const isSelected = panel.id === selectedPanelId;
                  return (
                    <div
                      key={panel.id}
                      onClick={() => setSelectedPanelId(panel.id)}
                      className={`flex items-center justify-between gap-2 px-2.5 py-2 text-xs transition-colors cursor-pointer ${
                        isSelected ? 'bg-white/[0.08] text-white' : 'text-[#9CA2B0] hover:bg-white/[0.03]'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="font-mono font-semibold text-[#D99B43] tabular-nums w-6 shrink-0">
                          #{panel.panel_order}
                        </span>
                        <span className="truncate">
                          {panel.dialogue_sequence[0]?.text ||
                            panel.camera_focus_note ||
                            'Silent / Action panel'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="font-mono text-[11px] text-[#7D8394] tabular-nums mr-1">
                          {panel.dialogue_sequence.length}L
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleReorderPanel(panel.id, -1);
                          }}
                          disabled={idx === 0}
                          aria-label="Move panel earlier"
                          className="rounded p-1 text-[#8C92A4] hover:bg-white/10 hover:text-white disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleReorderPanel(panel.id, 1);
                          }}
                          disabled={idx === activePage.panels.length - 1}
                          aria-label="Move panel later"
                          className="rounded p-1 text-[#8C92A4] hover:bg-white/10 hover:text-white disabled:opacity-25 cursor-pointer"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeletePanel(panel.id);
                          }}
                          aria-label="Delete panel"
                          className="rounded p-1 text-[#8C92A4] hover:bg-red-950/60 hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Selected Panel Frame, Camera Move & Dialogue */}
          {selectedPanel && (
            <div className="rounded-xl border border-white/[0.08] bg-[#111216] p-4 space-y-5">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-sm font-semibold text-white">
                    Panel #{selectedPanel.panel_order} Camera & Crop
                  </h2>
                  <span className="font-mono text-[11px] text-[#8C92A4]">
                    {aspectRatio} frame · 0–1000
                  </span>
                </div>

                {/* Live Framed Crop Thumbnail Preview */}
                {selectedPanel.thumbnailUrl && (
                  <div className="flex items-center gap-3 rounded-lg border border-white/[0.07] bg-[#08090C] p-2">
                    <div
                      className="overflow-hidden rounded border border-white/[0.1] bg-black shrink-0"
                      style={{
                        width: aspectRatio === '16:9' ? '96px' : '44px',
                        aspectRatio: aspectRatio === '16:9' ? '16 / 9' : '9 / 16',
                      }}
                    >
                      <img
                        src={selectedPanel.thumbnailUrl}
                        alt={`Cropped preview of panel ${selectedPanel.panel_order}`}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-contain bg-black"
                      />
                    </div>
                    <div className="min-w-0 text-[11px] text-[#8C92A4] space-y-0.5">
                      <div className="font-medium text-[#E5E7EB]">Live {aspectRatio} Framing Preview</div>
                      <p className="truncate">
                        Updates automatically as you resize handles on the canvas.
                      </p>
                    </div>
                  </div>
                )}

                <label className="block space-y-1">
                  <span className="block text-[11px] text-[#8C92A4]">Camera Choreography</span>
                  <select
                    value={selectedPanel.camera_motion_hint || 'dramatic_zoom_in'}
                    onChange={(e) => handleUpdateMotion(e.target.value as CameraMotionHint)}
                    className="w-full rounded-lg border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-white cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                  >
                    {MOTION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="grid grid-cols-4 gap-2">
                  {(
                    [
                      { label: 'ymin', idx: 0 },
                      { label: 'xmin', idx: 1 },
                      { label: 'ymax', idx: 2 },
                      { label: 'xmax', idx: 3 },
                    ] as const
                  ).map((coord) => (
                    <label key={coord.label} className="space-y-1">
                      <span className="block font-mono text-[11px] text-[#8C92A4]">
                        {coord.label}
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        value={selectedPanel.bounding_box[coord.idx]}
                        onChange={(e) =>
                          handleUpdateCoord(coord.idx, Number(e.target.value))
                        }
                        className="w-full rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2 py-1 font-mono text-xs text-white tabular-nums focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                      />
                    </label>
                  ))}
                </div>
              </div>

              <div className="border-t border-white/[0.07] pt-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-sm font-semibold text-white">
                    Dialogue Sequence
                  </h3>
                  <button
                    type="button"
                    onClick={handleAddDialogue}
                    className="flex items-center gap-1 rounded-lg border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] cursor-pointer"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Add Line</span>
                  </button>
                </div>

                {selectedPanel.dialogue_sequence.length === 0 ? (
                  <p className="text-xs text-[#8C92A4] py-2">
                    Silent cinematic beat — the camera holds briefly with live choreography before panning to the next frame.
                  </p>
                ) : (
                  <div className="space-y-3 max-h-[340px] overflow-y-auto pr-1">
                    {selectedPanel.dialogue_sequence.map((line, lineIdx) => (
                      <div
                        key={line.id}
                        className="space-y-2 border-b border-white/[0.06] pb-3 last:border-b-0 last:pb-0"
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={line.speaker_name}
                            onChange={(e) =>
                              handleUpdateDialogue(line.id, { speaker_name: e.target.value })
                            }
                            placeholder="Speaker"
                            aria-label="Speaker name"
                            className="flex-1 min-w-0 rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1 text-xs font-semibold text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                          />
                          <select
                            aria-label="Speaker gender"
                            value={line.speaker_gender || 'neutral'}
                            onChange={(e) =>
                              handleUpdateDialogue(line.id, {
                                speaker_gender: e.target.value as SpeakerGender,
                              })
                            }
                            className="rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2 py-1 text-xs text-[#D1D5DB] cursor-pointer"
                          >
                            <option value="male">Male</option>
                            <option value="female">Female</option>
                            <option value="neutral">Neutral</option>
                          </select>
                          <select
                            aria-label="Speaker age"
                            value={line.speaker_age_bracket || 'middle_aged'}
                            onChange={(e) =>
                              handleUpdateDialogue(line.id, {
                                speaker_age_bracket: e.target.value as SpeakerAgeBracket,
                              })
                            }
                            className="rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2 py-1 text-xs text-[#D1D5DB] cursor-pointer"
                          >
                            <option value="child">Child</option>
                            <option value="teen">Teen</option>
                            <option value="young_adult">Young</option>
                            <option value="middle_aged">Adult</option>
                            <option value="older">Older</option>
                            <option value="elderly">Elderly</option>
                          </select>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleMoveDialogue(lineIdx, -1)}
                              disabled={lineIdx === 0}
                              aria-label="Move line earlier"
                              className="rounded p-1 text-[#8C92A4] hover:text-white disabled:opacity-25 cursor-pointer"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleMoveDialogue(lineIdx, 1)}
                              disabled={lineIdx === selectedPanel.dialogue_sequence.length - 1}
                              aria-label="Move line later"
                              className="rounded p-1 text-[#8C92A4] hover:text-white disabled:opacity-25 cursor-pointer"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteDialogue(line.id)}
                              aria-label="Delete line"
                              className="rounded p-1 text-[#8C92A4] hover:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>

                        <textarea
                          rows={2}
                          value={line.text}
                          onChange={(e) =>
                            handleUpdateDialogue(line.id, { text: e.target.value })
                          }
                          placeholder="Spoken dialogue or caption text..."
                          aria-label="Dialogue text"
                          className="w-full resize-none rounded-md border border-white/[0.1] bg-[#0B0C0F] px-2.5 py-1.5 text-xs text-[#F3F4F6] leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D99B43]"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
