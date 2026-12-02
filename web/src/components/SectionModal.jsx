import { useEffect, useRef, useState } from 'react';
import { createSection, updateSection } from '../api';

const INPUT_CLASS =
  'w-full rounded-lg border border-[#c3ccc5] bg-[#f8faf8] px-2.5 py-2 text-sm font-normal text-[#16201a] placeholder:text-[#55625a] hover:border-[#55625a] disabled:cursor-not-allowed disabled:opacity-65 dark:border-[#3a4641] dark:bg-[#1b231f] dark:text-[#e6ece8] dark:placeholder:text-[#9aa8a0]';

export default function SectionModal({ open, section, onClose, onSaved }) {
  const dialogRef = useRef(null);
  const isEditing = section !== null;

  const [id, setId] = useState('');
  const [sectionCode, setSectionCode] = useState('');
  const [courseTitle, setCourseTitle] = useState('');
  const [room, setRoom] = useState('');
  const [schedule, setSchedule] = useState('');
  const [enlisted, setEnlisted] = useState('0');
  const [capacity, setCapacity] = useState('');
  const [originNode, setOriginNode] = useState('auto');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      setError('');
      setOriginNode('auto');
      if (section) {
        setId(String(section.id));
        setSectionCode(section.section);
        setCourseTitle(section.courseTitle);
        setRoom(section.room);
        setSchedule(section.time);
        setEnlisted(String(section.enlisted));
        setCapacity(String(section.capacity));
      } else {
        setId('');
        setSectionCode('');
        setCourseTitle('');
        setRoom('');
        setSchedule('');
        setEnlisted('0');
        setCapacity('');
      }
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, section]);

  async function handleSubmit(event) {
    event.preventDefault();
    if (saving) return;

    const parsedId = Number.parseInt(id, 10);
    const parsedEnlisted = Number.parseInt(enlisted, 10);
    const parsedCapacity = Number.parseInt(capacity, 10);

    if (!isEditing && (!Number.isInteger(parsedId) || parsedId < 0)) {
      setError('Section ID must be a non-negative integer.');
      return;
    }
    if (!courseTitle.trim() || !sectionCode.trim() || !room.trim() || !schedule.trim()) {
      setError('Course title, section, room, and schedule are required.');
      return;
    }
    if (isEditing) {
      if (!Number.isInteger(parsedCapacity) || parsedCapacity < 0) {
        setError('Capacity must be a non-negative integer.');
        return;
      }
      if (parsedCapacity < section.enlisted) {
        setError(`Capacity cannot be less than current enlisted count (${section.enlisted}).`);
        return;
      }
    } else {
      if (
        !Number.isInteger(parsedEnlisted) ||
        parsedEnlisted < 0 ||
        !Number.isInteger(parsedCapacity) ||
        parsedCapacity < 0
      ) {
        setError('Enlisted and capacity must be non-negative integers.');
        return;
      }
      if (parsedEnlisted > parsedCapacity) {
        setError('Enlisted cannot exceed capacity.');
        return;
      }
    }

    const payload = {
      course_title: courseTitle.trim(),
      section: sectionCode.trim(),
      room: room.trim(),
      schedule: schedule.trim(),
      capacity: parsedCapacity,
    };
    if (!isEditing) {
      payload.id = parsedId;
      payload.enlisted = parsedEnlisted;
    }
    if (originNode !== 'auto') {
      payload.originNode = Number(originNode);
    }

    setSaving(true);
    setError('');
    try {
      const message = isEditing
        ? await updateSection(section.id, payload)
        : await createSection(payload);
      onSaved(message);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  let idHint = 'IDs < 1000 replicate to Node 2; IDs >= 1000 replicate to Node 3.';
  if (isEditing) {
    const frag = section.id < 1000 ? 'Node 2' : 'Node 3';
    idHint = `Commits on Node 1 and syncs to ${frag} (or queues if offline).`;
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-auto w-[min(520px,calc(100vw-32px))] rounded-[10px] border border-[#dce2dd] bg-white p-0 text-[#16201a] shadow-lg dark:border-[#2a3430] dark:bg-[#161d19] dark:text-[#e6ece8]"
      aria-labelledby="dialog-title"
    >
      <form onSubmit={handleSubmit} noValidate>
        <div className="flex items-center justify-between gap-3 border-b border-[#dce2dd] px-5 py-4 dark:border-[#2a3430]">
          <h2 id="dialog-title" className="text-base font-semibold">
            {isEditing ? `Edit section #${section.id}` : 'Add course section'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border border-[#c3ccc5] bg-white px-2.5 py-1 text-xs font-semibold text-[#16201a] hover:bg-[#f8faf8] dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]"
          >
            Close
          </button>
        </div>

        <div className="grid gap-3.5 px-5 py-4">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-[#f0c1bd] bg-[#fcebea] px-3 py-2.5 text-sm font-medium text-[#b3261e] dark:border-[#5e2c28] dark:bg-[#2e1614] dark:text-[#ff8a80]"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold">
              <span>Section ID</span>
              <input
                type="number"
                min="0"
                step="1"
                required
                disabled={isEditing}
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="e.g. 101 or 1001"
                className={INPUT_CLASS}
              />
              <small className="text-xs font-normal text-[#55625a] dark:text-[#9aa8a0]">{idHint}</small>
            </label>

            <label className="grid gap-1 text-sm font-semibold">
              <span>Section code</span>
              <input
                type="text"
                maxLength={10}
                required
                value={sectionCode}
                onChange={(e) => setSectionCode(e.target.value)}
                placeholder="e.g. S11"
                className={INPUT_CLASS}
              />
            </label>
          </div>

          <label className="grid gap-1 text-sm font-semibold">
            <span>Course title</span>
            <input
              type="text"
              maxLength={150}
              required
              value={courseTitle}
              onChange={(e) => setCourseTitle(e.target.value)}
              placeholder="e.g. STADVDB"
              className={INPUT_CLASS}
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold">
              <span>Room</span>
              <input
                type="text"
                maxLength={30}
                required
                value={room}
                onChange={(e) => setRoom(e.target.value)}
                placeholder="e.g. G301"
                className={INPUT_CLASS}
              />
            </label>

            <label className="grid gap-1 text-sm font-semibold">
              <span>Schedule</span>
              <input
                type="text"
                maxLength={50}
                required
                value={schedule}
                onChange={(e) => setSchedule(e.target.value)}
                placeholder="e.g. MW 09:15-10:45"
                className={INPUT_CLASS}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm font-semibold">
              <span>Enlisted</span>
              <input
                type="number"
                min="0"
                step="1"
                required={!isEditing}
                disabled={isEditing}
                value={enlisted}
                onChange={(e) => setEnlisted(e.target.value)}
                className={INPUT_CLASS}
              />
              {isEditing && (
                <small className="text-xs font-normal text-[#55625a] dark:text-[#9aa8a0]">
                  Managed via Enlist / Withdraw.
                </small>
              )}
            </label>

            <label className="grid gap-1 text-sm font-semibold">
              <span>Capacity</span>
              <input
                type="number"
                min="0"
                step="1"
                required
                value={capacity}
                onChange={(e) => setCapacity(e.target.value)}
                placeholder="e.g. 40"
                className={INPUT_CLASS}
              />
            </label>
          </div>

          <label className="grid gap-1 text-sm font-semibold">
            <span>Write node</span>
            <select
              value={originNode}
              onChange={(e) => setOriginNode(e.target.value)}
              className={INPUT_CLASS}
            >
              <option value="auto">Auto (Node 1, fragment fallback)</option>
              <option value="1">Node 1 (Central)</option>
              <option value="2">Node 2 (id &lt; 1000)</option>
              <option value="3">Node 3 (id &gt;= 1000)</option>
            </select>
          </label>
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-[#dce2dd] px-5 py-4 dark:border-[#2a3430]">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border border-[#c3ccc5] bg-white px-3.5 py-2 text-sm font-semibold text-[#16201a] hover:bg-[#f8faf8] dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="cursor-pointer rounded-lg border border-[#1d6b45] bg-[#1d6b45] px-3.5 py-2 text-sm font-semibold text-white hover:bg-[#175838] disabled:cursor-not-allowed disabled:opacity-55 dark:border-[#4fb985] dark:bg-[#4fb985] dark:text-[#08130d] dark:hover:bg-[#3ea875]"
          >
            {saving ? 'Saving…' : isEditing ? 'Save changes' : 'Add section'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
