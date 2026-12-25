import React, { useEffect, useMemo, useState } from 'react';
import { Copy, Check, Search, X } from 'lucide-react';
import { DicomSliceRef, DicomTagEntry } from '../types/dicom';
import { extractAllDicomTags } from '../engine/dicomDecoder';

interface DicomTagsModalProps {
  slice: DicomSliceRef | null;
  onClose: () => void;
}

type FilterCat = 'all' | DicomTagEntry['category'];

export const DicomTagsModal: React.FC<DicomTagsModalProps> = ({ slice, onClose }) => {
  const [tags, setTags] = useState<DicomTagEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<FilterCat>('all');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!slice) return;
    let cancelled = false;
    setLoading(true);
    setTags([]);

    (async () => {
      try {
        const list = await extractAllDicomTags(slice);
        if (!cancelled) setTags(list);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [slice]);

  useEffect(() => {
    if (!slice) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, slice]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tags.filter((t) => {
      if (category !== 'all' && t.category !== category) return false;
      if (!q) return true;
      return (
        t.tag.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.value.toLowerCase().includes(q) ||
        t.vr.toLowerCase().includes(q)
      );
    });
  }, [category, query, tags]);

  if (!slice) return null;

  const handleCopyTsv = async () => {
    const lines = ['Tag\tVR\tDescription\tValue'];
    for (const t of filtered) {
      lines.push(`${t.tag}\t${t.vr}\t${t.name}\t${t.value}`);
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in non-secure context
    }
  };

  return (
    <div className="mpr-backdrop" role="dialog" aria-modal="true" aria-label="DICOM Tag Inspector">
      <div className="tags-modal">
        <div className="mpr-header">
          <div>
            <strong>DICOM Header &amp; Tag Inspector</strong> — {slice.fileName} ({tags.length} elements)
          </div>
          <div className="mpr-controls">
            <button type="button" className="tool-btn" onClick={handleCopyTsv}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? 'Copied TSV' : 'Copy Table'}</span>
            </button>
            <button type="button" className="rail-icon-btn" onClick={onClose} title="Close (Esc)">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="tags-filter-bar">
          <div className="tags-search-wrap">
            <Search size={14} className="muted-icon" />
            <input
              type="text"
              placeholder="Search tags (e.g. Magnetic Field, 0018,0050, Contrast, KVP, Siemens, Date)…"
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="layout-pill-group">
            {([
              ['all', 'All'],
              ['patient', 'Patient/Study'],
              ['acquisition', 'Acquisition/MR-CT'],
              ['geometry', 'Geometry/Spacing'],
              ['pixel', 'Pixel/Window'],
            ] as [FilterCat, string][]).map(([cat, label]) => (
              <button
                key={cat}
                type="button"
                className={`mini-pill ${category === cat ? 'selected' : ''}`}
                onClick={() => setCategory(cat)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="tags-table-wrap">
          {loading ? (
            <div className="mpr-status">Reading DICOM metadata elements…</div>
          ) : (
            <table className="tags-table">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th>VR</th>
                  <th>Element Name</th>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((t) => (
                  <tr key={t.rawKey}>
                    <td className="mono">{t.tag}</td>
                    <td className="mono muted">{t.vr}</td>
                    <td>{t.name}</td>
                    <td className="mono val-cell">{t.value}</td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={4} className="empty-tags">
                      No matching DICOM tags found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
