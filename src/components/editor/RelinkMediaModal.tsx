import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Clock,
  Film,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Link2,
  Loader2,
  Music,
  X,
} from 'lucide-react';
import { getMissingMediaRefs } from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { formatBytes, formatProjectDate, formatTimeShort } from '../../utils/format';

export const RelinkMediaModal: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const showRelinkModal = useEditorStore((s) => s.showRelinkModal);
  const setShowRelinkModal = useEditorStore((s) => s.setShowRelinkModal);
  const relinkMediaFile = useEditorStore((s) => s.relinkMediaFile);
  const relinkMultipleFiles = useEditorStore((s) => s.relinkMultipleFiles);

  const [busyId, setBusyId] = useState<string | null>(null);
  const targetMediaIdRef = useRef<string | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const batchInputRef = useRef<HTMLInputElement | null>(null);
  const [galleryAccept, setGalleryAccept] = useState<string>('video/*');

  const missingItems = useMemo(
    () => (project ? getMissingMediaRefs(project, mediaMap) : []),
    [project, mediaMap],
  );

  if (!showRelinkModal || !project || missingItems.length === 0) return null;

  const triggerSinglePick = (
    mediaId: string,
    kind: 'video' | 'audio' | 'image',
    mode: 'files' | 'gallery',
  ) => {
    targetMediaIdRef.current = mediaId;
    if (mode === 'files') {
      filesInputRef.current?.click();
    } else {
      const acc =
        kind === 'audio'
          ? 'audio/*,.mp3,.wav,.m4a,.aac,.ogg'
          : kind === 'image'
            ? 'image/*'
            : 'video/*';
      setGalleryAccept(acc);
      window.setTimeout(() => galleryInputRef.current?.click(), 10);
    }
  };

  const handleSingleFileSelected = async (file: File | undefined) => {
    const targetId = targetMediaIdRef.current;
    if (!file || !targetId) return;
    setBusyId(targetId);
    try {
      await relinkMediaFile(targetId, file);
    } finally {
      setBusyId(null);
      targetMediaIdRef.current = null;
    }
  };

  const handleBatchFilesSelected = async (files: File[]) => {
    if (files.length === 0) return;
    setBusyId('__batch__');
    try {
      await relinkMultipleFiles(files);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      data-testid="relink-media-modal"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 85,
        background: 'rgba(0, 0, 0, 0.86)',
        backdropFilter: 'blur(10px)',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
      }}
    >
      {/* Hidden pickers: Files (no accept so iOS opens Files app directly without slow 4K transcode) */}
      <input
        ref={filesInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          void handleSingleFileSelected(f);
          e.target.value = '';
        }}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept={galleryAccept}
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          void handleSingleFileSelected(f);
          e.target.value = '';
        }}
      />
      <input
        ref={batchInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          void handleBatchFilesSelected(files);
          e.target.value = '';
        }}
      />

      <div
        style={{
          background: '#131317',
          borderTopLeftRadius: 20,
          borderTopRightRadius: 20,
          borderTop: '1px solid rgba(255,255,255,0.12)',
          padding: '14px 14px 20px',
          maxHeight: '86%',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: 'rgba(245, 158, 11, 0.16)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                color: '#fbbf24',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Link2 size={17} />
            </div>
            <div>
              <div style={{ fontSize: 15, fontWeight: 800, color: '#ffffff' }}>
                Reconectar Mídia ({missingItems.length})
              </div>
              <div style={{ fontSize: 11, color: '#9ca3af', lineHeight: 1.35, marginTop: 2 }}>
                Todos os seus cortes, keyframes, curvas e cores estão salvos. Selecione o arquivo
                original abaixo para restaurar tudo na hora.
              </div>
            </div>
          </div>

          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setShowRelinkModal(false)}
            aria-label="Fechar reconectar mídia"
          >
            <X size={20} color="#9ca3af" />
          </button>
        </div>

        {/* Batch Auto-Match Button when 2+ files are missing */}
        {missingItems.length > 1 && (
          <button
            type="button"
            disabled={busyId !== null}
            onClick={() => batchInputRef.current?.click()}
            style={{
              width: '100%',
              padding: '9px 12px',
              borderRadius: 10,
              background: 'rgba(0, 229, 223, 0.14)',
              border: '1px solid rgba(0, 229, 223, 0.5)',
              color: '#00E5DF',
              fontSize: 12,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
              cursor: 'pointer',
            }}
          >
            {busyId === '__batch__' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <FolderOpen size={14} />
            )}
            <span>Selecionar todos de uma vez (auto-combinar)</span>
          </button>
        )}

        {/* Missing Media Cards with Full Saved Metadata */}
        <div
          className="no-scrollbar"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            overflowY: 'auto',
            flex: 1,
          }}
        >
          {missingItems.map(({ meta, usageCount, usageLabels }) => {
            const isBusy = busyId === meta.id;
            const KindIcon =
              meta.kind === 'audio' ? Music : meta.kind === 'image' ? ImageIcon : Film;

            return (
              <div
                key={meta.id}
                data-testid={`relink-card-${meta.id}`}
                style={{
                  background: '#1a1a20',
                  border: '1px solid rgba(255,255,255,0.09)',
                  borderRadius: 12,
                  padding: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  {/* Saved Reference Thumbnail */}
                  <div
                    style={{
                      width: 62,
                      height: 62,
                      borderRadius: 8,
                      background: '#0e0e12',
                      border: '1px solid rgba(255,255,255,0.1)',
                      overflow: 'hidden',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {meta.thumbnail ? (
                      <img
                        src={meta.thumbnail}
                        alt={meta.name}
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      />
                    ) : (
                      <KindIcon size={22} color="#fbbf24" />
                    )}
                  </div>

                  {/* Title + FileName + Metadata Grid */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        color: '#ffffff',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {meta.name}
                    </div>
                    {meta.fileName && meta.fileName !== meta.name && (
                      <div
                        style={{
                          fontSize: 10,
                          color: '#00E5DF',
                          fontFamily: 'monospace',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          marginTop: 1,
                        }}
                      >
                        {meta.fileName}
                      </div>
                    )}

                    <div
                      className="tabular-nums"
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '4px 10px',
                        marginTop: 5,
                        fontSize: 10.5,
                        color: '#d1d5db',
                      }}
                    >
                      {meta.kind !== 'image' && meta.duration > 0 && (
                        <span style={metaChipStyle}>
                          <Clock size={10} color="#9ca3af" /> {formatTimeShort(meta.duration)}
                        </span>
                      )}
                      {meta.sizeBytes > 0 && (
                        <span style={metaChipStyle}>
                          <HardDrive size={10} color="#9ca3af" /> {formatBytes(meta.sizeBytes)}
                        </span>
                      )}
                      {meta.lastModified > 0 && (
                        <span style={metaChipStyle}>
                          <Calendar size={10} color="#9ca3af" /> {formatProjectDate(meta.lastModified)}
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: 10, color: '#9ca3af', marginTop: 4 }}>
                      {meta.width > 0 && meta.height > 0 ? `${meta.width}×${meta.height} · ` : ''}
                      Usado em <b style={{ color: '#fde68a' }}>{usageCount}</b>{' '}
                      {usageCount === 1 ? 'trecho' : 'trechos'} ({usageLabels.join(', ')})
                    </div>
                  </div>
                </div>

                {/* Picker Action Buttons */}
                <div style={{ display: 'flex', gap: 7 }}>
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => triggerSinglePick(meta.id, meta.kind, 'files')}
                    style={{
                      flex: 1.3,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: '#00E5DF',
                      border: 'none',
                      color: '#000000',
                      fontSize: 11.5,
                      fontWeight: 800,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    {isBusy ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <FolderOpen size={13} />
                    )}
                    <span>
                      {meta.kind === 'video' ? 'Arquivos (4K rápido)' : 'Selecionar arquivo'}
                    </span>
                  </button>

                  {meta.kind === 'video' && (
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => triggerSinglePick(meta.id, meta.kind, 'gallery')}
                      style={{
                        flex: 1,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: '#26262e',
                        border: '1px solid rgba(255,255,255,0.12)',
                        color: '#e5e7eb',
                        fontSize: 11.5,
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      Galeria
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 10.5,
            color: '#9ca3af',
            background: 'rgba(255,255,255,0.04)',
            padding: '7px 10px',
            borderRadius: 8,
          }}
        >
          <AlertTriangle size={13} color="#fbbf24" style={{ flexShrink: 0 }} />
          <span>
            Dica iPhone: prefira <b>Arquivos (4K rápido)</b> para reconectar sem esperar o iOS
            reconverter o vídeo.
          </span>
        </div>

        <button
          type="button"
          onClick={() => setShowRelinkModal(false)}
          style={{
            width: '100%',
            padding: '9px',
            borderRadius: 10,
            background: '#1e1e25',
            border: '1px solid rgba(255,255,255,0.1)',
            color: '#d1d5db',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Ver timeline primeiro (reconectar depois)
        </button>
      </div>
    </div>
  );
};

const metaChipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
};
