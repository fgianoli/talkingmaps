/**
 * TalkingMaps – Undo/Redo Manager
 * Snapshot-based undo/redo for the story editor.
 * Stores deep-cloned copies of the entire slides array.
 */
const UndoManager = {
    _history: [],
    _pointer: -1,
    _maxHistory: 50,
    // True once the present state sits on top of the history (after an undo)
    _tipIsCurrent: false,

    /**
     * Reset history (call when loading a new story).
     */
    reset() {
        this._history = [];
        this._pointer = -1;
        this._tipIsCurrent = false;
    },

    /**
     * Push a snapshot of the current slides state.
     * Trims any future states after the current pointer (discards redo stack).
     * @param {Array} slides - the slides array to snapshot
     */
    push(slides) {
        // Deep clone to avoid reference issues
        const snapshot = JSON.parse(JSON.stringify(slides));

        // After an undo the entry at the pointer IS the present state, which is
        // what is being pushed now: drop it along with the redo stack, or it would
        // sit in the history twice and cost one undo step that does nothing.
        if (this._tipIsCurrent) {
            this._history = this._history.slice(0, this._pointer);
        } else if (this._pointer < this._history.length - 1) {
            this._history = this._history.slice(0, this._pointer + 1);
        }
        this._tipIsCurrent = false;

        this._history.push(snapshot);

        // Enforce max history limit
        if (this._history.length > this._maxHistory) {
            this._history.shift();
        }

        this._pointer = this._history.length - 1;
    },

    /**
     * Undo: return the previous state, or null if nothing to undo.
     * @returns {Array|null} deep-cloned slides array or null
     */
    undo(current) {
        if (!this.canUndo()) return null;
        // Snapshots are taken BEFORE each change, so the history holds every past
        // state but not the present one. Stepping back from the top therefore has
        // to return the top entry itself — stepping to the one below it undid two
        // changes at once — and the present has to be kept, or redo could never
        // come back to it.
        if (!this._tipIsCurrent) {
            if (current !== undefined) {
                this._history.push(JSON.parse(JSON.stringify(current)));
                this._tipIsCurrent = true;
                this._pointer = this._history.length - 1;
            } else {
                // No present state supplied: the old behaviour, one step down
            }
        }
        this._pointer--;
        return JSON.parse(JSON.stringify(this._history[this._pointer]));
    },

    /**
     * Redo: return the next state, or null if nothing to redo.
     * @returns {Array|null} deep-cloned slides array or null
     */
    redo() {
        if (!this.canRedo()) return null;
        this._pointer++;
        return JSON.parse(JSON.stringify(this._history[this._pointer]));
    },

    /**
     * A slide brought back by undo is created again on the server and gets a new
     * id. Every snapshot that still holds the old one has to follow, or stepping
     * through the history would bring the dead id back.
     */
    remapId(oldId, newId) {
        this._history.forEach(snapshot => {
            snapshot.forEach(slide => { if (slide.id === oldId) slide.id = newId; });
        });
    },

    /**
     * @returns {boolean} true if undo is available
     */
    canUndo() {
        // Until the present has been added on top, the top entry itself is a
        // state to go back to
        return this._tipIsCurrent ? this._pointer > 0 : this._pointer >= 0;
    },

    /**
     * @returns {boolean} true if redo is available
     */
    canRedo() {
        return this._pointer < this._history.length - 1;
    },
};
