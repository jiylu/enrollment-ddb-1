-- Run this on ALL THREE nodes (homogeneous schema).
-- Node 1 receives every row; Node 2 and Node 3 receive non-overlapping
-- fragments that together equal Node 1.

CREATE DATABASE IF NOT EXISTS enlistment;
USE enlistment;

CREATE TABLE IF NOT EXISTS course_sections (
  id            INT UNSIGNED  NOT NULL PRIMARY KEY,
  course_title  VARCHAR(150)  NOT NULL,
  section       VARCHAR(10)   NOT NULL,
  room          VARCHAR(30)   NOT NULL,
  schedule      VARCHAR(50)   NOT NULL,   -- shown as "Time", e.g. "MW 09:15-10:45"
  enlisted      INT UNSIGNED  NOT NULL DEFAULT 0,
  capacity      INT UNSIGNED  NOT NULL,
  CONSTRAINT chk_enlisted_capacity CHECK (enlisted <= capacity)
) ENGINE = InnoDB;

-- Durable transactional outbox on Node 1 for replicating committed writes
-- (course CRUD and seat changes) to Node 2 (id < 1000) and Node 3 (id >= 1000).
CREATE TABLE IF NOT EXISTS replication_outbox (
  seq           BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  section_id    INT UNSIGNED     NOT NULL,
  target_node   TINYINT UNSIGNED NOT NULL,
  op            ENUM('upsert', 'delete') NOT NULL,
  course_title  VARCHAR(150)     NULL,
  section       VARCHAR(10)      NULL,
  room          VARCHAR(30)      NULL,
  schedule      VARCHAR(50)      NULL,
  enlisted      INT UNSIGNED     NULL,
  capacity      INT UNSIGNED     NULL,
  created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_outbox_section (section_id, seq),
  INDEX idx_outbox_target (target_node, seq)
) ENGINE = InnoDB;
