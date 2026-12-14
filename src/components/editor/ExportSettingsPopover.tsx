import React from 'react';
import { estimateExportSizeMB, getBitrateBps } from '../../engine/export/exportSettings';
import type {
  ExportBitratePreset,
  ExportFps,
  ExportResolution,
  ExportSettings,
  FrameInterpolationMode,
} from '../../types/editor';

interface ExportSettingsPopoverProps {
  settings: ExportSettings;
  totalDuration: number;
  onChange: (patch: Partial<ExportSettings>) => void;
  onClose: () => void;
}

const RESOLUTIONS: { value: ExportResolution; label: string }[] = [
  { value: '480p', label: '480P' },
  { value: '720p', label: '720P' },
  { value: '1080p', label: '1080P' },
];

const FPS_OPTIONS: ExportFps[] = [24, 25, 30, 50, 60];

const BITRATE_PRESETS: { value: ExportBitratePreset; label: string }[] = [
  { value: 'low', label: 'Baixa' },
  { value: 'recommended', label: 'Recomendada' },
  { value: 'high', label: 'Alta' },
  { value: 'ultra', label: 'Ultra' },
];

const INTERPOLATION_OPTIONS: { value: FrameInterpolationMode; label: string }[] = [
  { value: 'none', label: 'Padrão' },
  { value: 'blend', label: 'Mesclar' },
  { value: 'optical-flow', label: 'Fluxo óptico' },
];

export const ExportSettingsPopover: React.FC<ExportSettingsPopoverProps> = ({
  settings,
  totalDuration,
  onChange,
  onClose,
}) => {
  const estMb = estimateExportSizeMB(totalDuration, settings);
  const currentMbps = Number((getBitrateBps(settings) / 1_000_000).toFixed(1));

  return (
    <>
      <div
        onClick={onClose}
        style={{ position: 'fixed', inset: 0, zIndex: 45, background: 'rgba(0,0,0,0.35)' }}
      />
      <div
        data-testid="export-settings-popover"
        style={{
          position: 'absolute',
          top: 52,
          right: 10,
          left: 10,
          zIndex: 50,
          background: '#1c1c21',
          border: '1px solid rgba(255,255,255,0.12)',
          borderRadius: 16,
          padding: '16px 16px 14px',
          boxShadow: '0 20px 50px rgba(0,0,0,0.85)',
        }}
      >
        {/* Resolução */}
        <div style={{ marginBottom: 14 }}>
          <div style={rowHeaderStyle}>
            <span>Resolução</span>
            <span style={{ color: '#00E5DF', fontWeight: 700 }}>
              {settings.resolution.toUpperCase()}
            </span>
          </div>
          <div style={segmentedStyle}>
            {RESOLUTIONS.map((r) => {
              const active = settings.resolution === r.value;
              return (
                <button
                  key={r.value}
                  type="button"
                  onClick={() => onChange({ resolution: r.value })}
                  style={{
                    ...segmentBtnStyle,
                    background: active ? '#2f2f37' : 'transparent',
                    color: active ? '#00E5DF' : '#9ca3af',
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  {r.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Taxa de quadros */}
        <div style={{ marginBottom: 14 }}>
          <div style={rowHeaderStyle}>
            <span>Taxa de quadros</span>
            <span className="tabular-nums" style={{ color: '#00E5DF', fontWeight: 700 }}>
              {settings.fps} fps
            </span>
          </div>
          <div style={segmentedStyle}>
            {FPS_OPTIONS.map((fps) => {
              const active = settings.fps === fps;
              return (
                <button
                  key={fps}
                  type="button"
                  onClick={() => onChange({ fps })}
                  className="tabular-nums"
                  style={{
                    ...segmentBtnStyle,
                    background: active ? '#2f2f37' : 'transparent',
                    color: active ? '#00E5DF' : '#9ca3af',
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  {fps}
                </button>
              );
            })}
          </div>
        </div>

        {/* Taxa de código (Bitrate) */}
        <div style={{ marginBottom: 12 }}>
          <div style={rowHeaderStyle}>
            <span>Taxa de código (Mbps)</span>
            <span className="tabular-nums" style={{ color: '#00E5DF', fontWeight: 700 }}>
              {currentMbps} Mbps
            </span>
          </div>
          <div style={segmentedStyle}>
            {BITRATE_PRESETS.map((b) => {
              const active = settings.bitratePreset === b.value;
              return (
                <button
                  key={b.value}
                  type="button"
                  onClick={() => onChange({ bitratePreset: b.value })}
                  style={{
                    ...segmentBtnStyle,
                    background: active ? '#2f2f37' : 'transparent',
                    color: active ? '#00E5DF' : '#9ca3af',
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  {b.label}
                </button>
              );
            })}
          </div>

          {/* Fine custom Mbps slider */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
            <span style={{ fontSize: 11, color: '#9ca3af', whiteSpace: 'nowrap' }}>
              Personalizar:
            </span>
            <input
              type="range"
              min={6}
              max={60}
              step={2}
              value={settings.bitratePreset === 'custom' ? settings.customBitrateMbps : currentMbps}
              onChange={(e) =>
                onChange({
                  bitratePreset: 'custom',
                  customBitrateMbps: Number(e.target.value),
                })
              }
              style={{ flex: 1, accentColor: '#00E5DF' }}
            />
          </div>
        </div>

        {/* Fluidez entre quadros (Mais suave - estilo CapCut) */}
        <div data-testid="export-interpolation-control" style={{ marginBottom: 12 }}>
          <div style={rowHeaderStyle}>
            <span>Fluidez entre quadros</span>
            <span style={{ color: '#00E5DF', fontWeight: 700, fontSize: 11 }}>
              {(settings.frameInterpolation || 'none') === 'optical-flow'
                ? 'Fluxo óptico'
                : settings.frameInterpolation === 'blend'
                  ? 'Mesclar'
                  : 'Padrão'}
            </span>
          </div>
          <div style={segmentedStyle}>
            {INTERPOLATION_OPTIONS.map((opt) => {
              const current = settings.frameInterpolation || 'none';
              const active = current === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`export-interp-${opt.value}`}
                  onClick={() => onChange({ frameInterpolation: opt.value })}
                  style={{
                    ...segmentBtnStyle,
                    background: active ? '#2f2f37' : 'transparent',
                    color: active ? '#00E5DF' : '#9ca3af',
                    fontWeight: active ? 700 : 500,
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <div style={{ fontSize: 10, color: '#6b7280', marginTop: 5, lineHeight: 1.3 }}>
            {(settings.frameInterpolation || 'none') === 'none'
              ? 'Padrão usa os quadros originais. Para preservar um vídeo de 60 fps, escolha 60 fps acima; não é necessário interpolar.'
              : 'Cria quadros intermediários para câmera lenta e conversão de 30 para 60 fps.'}
          </div>
        </div>

        <div
          className="tabular-nums"
          style={{
            borderTop: '1px solid rgba(255,255,255,0.08)',
            paddingTop: 10,
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 12,
            color: '#9ca3af',
          }}
        >
          <span>Tamanho estimado do arquivo</span>
          <span style={{ color: '#ffffff', fontWeight: 700 }}>≈ {estMb} MB</span>
        </div>
      </div>
    </>
  );
};

const rowHeaderStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  fontSize: 12,
  color: '#e5e7eb',
  fontWeight: 600,
  marginBottom: 6,
};

const segmentedStyle: React.CSSProperties = {
  display: 'flex',
  background: '#121215',
  borderRadius: 10,
  padding: 3,
  gap: 2,
};

const segmentBtnStyle: React.CSSProperties = {
  flex: 1,
  border: 'none',
  borderRadius: 7,
  padding: '7px 4px',
  fontSize: 12,
  cursor: 'pointer',
};
