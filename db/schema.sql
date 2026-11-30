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
