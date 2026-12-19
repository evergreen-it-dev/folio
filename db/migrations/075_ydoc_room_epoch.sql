-- Room epochs: the order of the rooms of one page. A room takes a number from
-- ydoc_room_epoch_seq when it opens (a later room has a higher one), and every
-- write of its state to ydoc_state (the snapshot, the marker and pending hash)
-- applies only while the row's room_epoch is not higher than the writer's. A
-- save of a room that a newer room has replaced (its final write outlasted the
-- wait of the reopen, a connection that hung and woke up) therefore lands
-- nowhere, wherever and whenever it reaches the database. Rows from before this
-- migration have epoch 0: any room's first write wins over them.
CREATE SEQUENCE IF NOT EXISTS ydoc_room_epoch_seq;
ALTER TABLE ydoc_state ADD COLUMN IF NOT EXISTS room_epoch bigint NOT NULL DEFAULT 0;
