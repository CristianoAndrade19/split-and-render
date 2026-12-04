import React, { useRef, useState } from 'react';
import { Check, Film, FolderPlus, HardDrive, Sparkles, X } from 'lucide-react';
import { useEditorStore } from '../../store/useEditorStore';
import { formatBytes } from '../../utils/format';

interface SampleItem {
  id: string;
  name: string;
  url: string;
  durationLabel: string;
  badge: string;
  gradient: string;
}

const BASE_URL = import.meta.env.BASE_URL;

const SAMPLE_LIBRARY: SampleItem[] = [
  {
    id: 'sample-urban',
    name: 'Cena Urbana 1080p60',
    url: `${BASE_URL}samples/cena-urbana-1080p60.mp4`,
    durationLabel: '00:04',
    badge: '1080P 60',
    gradient: 'linear-gradient(135deg, #0ea5e9 0%, #00E5DF 100%)',
  },
  {
    id: 'sample-portrait',
    name: 'Cores Retrato 1080p60',
    url: `${BASE_URL}samples/cores-retrato-1080p60.mp4`,
    durationLabel: '00:04',
    badge: '1080P 60',
    gradient: 'linear-gradient(135deg, #f97316 0%, #ec4899 100%)',
  },
];

export const MediaPickerModal: React.FC = () => {
  const showMediaPicker = useEditorStore((s) => s.showMediaPicker);
  const setShowMediaPicker = useEditorStore((s) => s.setShowMediaPicker);
  const activeProjectId = useEditorStore((s) => s.activeProjectId);
  const createProjectWithFiles = useEditorStore((s) => s.createProjectWithFiles);
  const addMediaFilesToActiveProject = useEditorStore((s) => s.addMediaFilesToActiveProject);
  const addSampleUrlsToActiveProject = useEditorStore((s) => s.addSampleUrlsToActiveProject);
  const createProjectWithSampleClips = useEditorStore((s) => s.createProjectWithSampleClips);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const turboFilesInputRef = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<'device' | 'samples'>('device');
  const [queuedFiles, setQueuedFiles] = useState<{ file: File; previewUrl: string }[]>([]);
  const [selectedSampleIds, setSelectedSampleIds] = useState<string[]>([
    'sample-urban',
    'sample-portrait',
  ]);
  const [importing, setImporting] = useState(false);

  if (!showMediaPicker) return null;

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const mapped = files.map((file) => ({
      file,
      previewUrl: URL.createObjectURL(file),
    }));
    setQueuedFiles((prev) => [...prev, ...mapped]);
    e.target.value = '';
  };

  const toggleSample = (id: string) => {
    setSelectedSampleIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleConfirm = async () => {
    if (importing) return;
    setImporting(true);
    try {
      if (tab === 'device' && queuedFiles.length > 0) {
        const files = queuedFiles.map((q) => q.file);
        if (activeProjectId) {
          await addMediaFilesToActiveProject(files);
        } else {
          await createProjectWithFiles(files);
        }
        queuedFiles.forEach((q) => URL.revokeObjectURL(q.previewUrl));
        setQueuedFiles([]);
      } else if (tab === 'samples' && selectedSampleIds.length > 0) {
        const chosen = SAMPLE_LIBRARY.filter((s) => selectedSampleIds.includes(s.id));
        if (activeProjectId) {
          await addSampleUrlsToActiveProject(chosen);
        } else if (chosen.length === 2) {
          await createProjectWithSampleClips();
        } else {
          const blobs = await Promise.all(
            chosen.map(async (s) => {
              const r = await fetch(s.url);
              if (!r.ok) throw new Error(`Falha ao carregar vídeo (${r.status}).`);
              const b = await r.blob();
              return new File([b], `${s.name}.mp4`, { type: 'video/mp4' });
            }),
          );
          await createProjectWithFiles(blobs);
        }
      }
    } finally {
      setImporting(false);
    }
  };

  const selectedCount =
    tab === 'device' ? queuedFiles.length : selectedSampleIds.length;

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 60,
        background: '#000000',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Header */}
      <div
        style={{
          height: 50,
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <button
          type="button"
          className="cc-icon-btn"
          onClick={() => setShowMediaPicker(false)}
          aria-label="Fechar seleção"
        >
          <X size={21} />
        </button>

        <div style={{ display: 'flex', gap: 18 }}>
          <button
            type="button"
            onClick={() => setTab('device')}
            style={{
              background: 'transparent',
              border: 'none',
              color: tab === 'device' ? '#ffffff' : '#6b7280',
              fontSize: 14,
              fontWeight: 700,
              padding: '6px 2px',
              borderBottom: tab === 'device' ? '2px solid #00E5DF' : '2px solid transparent',
              cursor: 'pointer',
            }}
          >
            Vídeos
          </button>
          <button
            type="button"
            onClick={() => setTab('samples')}
            style={{
              background: 'transparent',
              border: 'none',
              color: tab === 'samples' ? '#ffffff' : '#6b7280',
              fontSize: 14,
              fontWeight: 700,
              padding: '6px 2px',
              borderBottom: tab === 'samples' ? '2px solid #00E5DF' : '2px solid transparent',
              cursor: 'pointer',
            }}
          >
            Biblioteca Demo
          </button>
        </div>

        <div style={{ width: 32 }} />
      </div>

      {/* Content */}
      <div className="no-scrollbar" style={{ flex: 1, overflowY: 'auto', padding: 14 }}>
        <input
          ref={fileInputRef}
          type="file"
          accept="video/*,video/mp4,video/quicktime,.mp4,.mov,.m4v"
          multiple
          onChange={handleFilePick}
          style={{ display: 'none' }}
        />
        <input
          ref={turboFilesInputRef}
          type="file"
          multiple
          onChange={handleFilePick}
          style={{ display: 'none' }}
        />

        {tab === 'device' ? (
          <div>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              style={{
                width: '100%',
                padding: '16px 14px',
                borderRadius: 12,
                background: '#141418',
                border: '1.5px dashed rgba(0, 229, 223, 0.45)',
                color: '#ffffff',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              <FolderPlus size={24} color="#00E5DF" />
              <span style={{ fontSize: 14, fontWeight: 700 }}>
                Selecionar vídeos da Galeria
              </span>
              <span style={{ fontSize: 11, color: '#9ca3af' }}>
                MP4, MOV, WebM · Suporta múltiplos clipes
              </span>
            </button>

            <button
              type="button"
              onClick={() => turboFilesInputRef.current?.click()}
              style={{
                width: '100%',
                marginTop: 8,
                padding: '11px 12px',
                borderRadius: 10,
                background: '#12181a',
                border: '1px solid rgba(0, 229, 223, 0.25)',
                color: '#00E5DF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                fontSize: 12,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              <HardDrive size={15} />
              <span>Modo Turbo 4K / Arquivos (sem converter no iOS)</span>
            </button>

            <div
              style={{
                marginTop: 8,
                fontSize: 11,
                color: '#6b7280',
                lineHeight: 1.4,
                textAlign: 'center',
                padding: '0 6px',
              }}
            >
              Dica iPhone para vídeos 4K longos: na Galeria toque em <b>Opções → Formato: Atual</b>{' '}
              ou salve em <b>Arquivos</b> e use o Modo Turbo acima para evitar a demora de conversão do iOS.
            </div>

            {queuedFiles.length === 0 ? (
              <div
                style={{
                  marginTop: 22,
                  padding: 16,
                  borderRadius: 12,
                  background: '#111113',
                  textAlign: 'center',
                }}
              >
                <div style={{ fontSize: 12, color: '#9ca3af', marginBottom: 10 }}>
                  Não tem um vídeo à mão agora? Use os clipes 1080p 60fps de demonstração:
                </div>
                <button
                  type="button"
                  onClick={() => setTab('samples')}
                  style={{
                    background: '#1c1c20',
                    color: '#00E5DF',
                    border: '1px solid rgba(0,229,223,0.3)',
                    borderRadius: 999,
                    padding: '7px 14px',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <Sparkles size={13} /> Abrir Biblioteca Demo 1080p60
                </button>
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, 1fr)',
                  gap: 6,
                  marginTop: 14,
                }}
              >
                {queuedFiles.map((item, idx) => (
                  <div
                    key={`${item.file.name}-${idx}`}
                    style={{
                      position: 'relative',
                      aspectRatio: '9 / 16',
                      borderRadius: 8,
                      overflow: 'hidden',
                      background: '#18181b',
                      border: '2px solid #00E5DF',
                    }}
                  >
                    {item.file.size > 120 * 1024 * 1024 ? (
                      <div
                        style={{
                          width: '100%',
                          height: '100%',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 6,
                          padding: 8,
                          background: 'linear-gradient(135deg, #161b22, #0d1117)',
                        }}
                      >
                        <Film size={24} color="#00E5DF" />
                        <span
                          className="tabular-nums"
                          style={{ fontSize: 10, fontWeight: 700, color: '#00E5DF' }}
                        >
                          {formatBytes(item.file.size)}
                        </span>
                      </div>
                    ) : (
                      <video
                        src={item.previewUrl}
                        muted
                        playsInline
                        preload="metadata"
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      />
                    )}
                    <div
                      style={{
                        position: 'absolute',
                        top: 6,
                        right: 6,
                        width: 22,
                        height: 22,
                        borderRadius: '50%',
                        background: '#00E5DF',
                        color: '#000',
                        fontSize: 12,
                        fontWeight: 800,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      {idx + 1}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        URL.revokeObjectURL(item.previewUrl);
                        setQueuedFiles((prev) => prev.filter((_, i) => i !== idx));
                      }}
                      style={{
                        position: 'absolute',
                        top: 6,
                        left: 6,
                        width: 22,
                        height: 22,
                        borderRadius: '50%',
                        background: 'rgba(0,0,0,0.7)',
                        color: '#fff',
                        border: 'none',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                      }}
                    >
                      <X size={12} />
                    </button>
                    <div
                      style={{
                        position: 'absolute',
                        bottom: 4,
                        left: 5,
                        right: 5,
                        fontSize: 10,
                        fontWeight: 600,
                        color: '#fff',
                        textShadow: '0 1px 4px rgba(0,0,0,0.9)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {item.file.name}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 10 }}>
            {SAMPLE_LIBRARY.map((item) => {
              const orderIdx = selectedSampleIds.indexOf(item.id);
              const isSelected = orderIdx !== -1;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleSample(item.id)}
                  style={{
                    position: 'relative',
                    aspectRatio: '9 / 14',
                    borderRadius: 12,
                    overflow: 'hidden',
                    border: isSelected ? '2.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.1)',
                    background: item.gradient,
                    padding: 0,
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <video
                    src={item.url}
                    muted
                    playsInline
                    autoPlay
                    loop
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: 'cover',
                      opacity: 0.9,
                    }}
                  />
                  <div
                    style={{
                      position: 'absolute',
                      top: 8,
                      left: 8,
                      background: 'rgba(0,0,0,0.65)',
                      color: '#00E5DF',
                      fontSize: 10,
                      fontWeight: 700,
                      padding: '2px 6px',
                      borderRadius: 4,
                    }}
                  >
                    {item.badge}
                  </div>
                  <div
                    style={{
                      position: 'absolute',
                      top: 8,
                      right: 8,
                      width: 24,
                      height: 24,
                      borderRadius: '50%',
                      background: isSelected ? '#00E5DF' : 'rgba(0,0,0,0.55)',
                      border: isSelected ? 'none' : '1.5px solid #ffffff',
                      color: '#000',
                      fontSize: 12,
                      fontWeight: 800,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {isSelected ? orderIdx + 1 : ''}
                  </div>
                  <div
                    style={{
                      position: 'absolute',
                      inset: 'auto 0 0 0',
                      padding: '18px 8px 8px',
                      background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      color: '#fff',
                    }}
                  >
                    <span style={{ fontSize: 11, fontWeight: 600 }}>{item.name}</span>
                    <span className="tabular-nums" style={{ fontSize: 10, color: '#d1d5db' }}>
                      {item.durationLabel}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Tray */}
      <div
        style={{
          padding: '10px 14px 14px',
          borderTop: '1px solid rgba(255,255,255,0.08)',
          background: '#0e0e10',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#9ca3af', fontSize: 12 }}>
          <Film size={15} />
          <span>
            {selectedCount} {selectedCount === 1 ? 'vídeo selecionado' : 'vídeos selecionados'}
          </span>
        </div>
        <button
          type="button"
          data-testid="confirm-add-media-btn"
          disabled={selectedCount === 0 || importing}
          onClick={handleConfirm}
          className="cc-btn-cyan"
          style={{
            padding: '10px 20px',
            fontSize: 13,
            opacity: selectedCount === 0 || importing ? 0.4 : 1,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Check size={15} strokeWidth={3} />
          {importing ? 'Processando...' : `Adicionar (${selectedCount})`}
        </button>
      </div>
    </div>
  );
};
