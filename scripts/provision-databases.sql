-- MySQL 8 example for a new installation. Review the schema names first.
-- This file does not read .env. Skip it when databases already exist.
-- Account creation and grants depend on the service identities and allowed
-- hosts. Provision them separately, without granting schema writes to services.
-- Use db:plan and a reviewed digest for tables, columns and indexes.

CREATE DATABASE IF NOT EXISTS closechat CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

-- For CLOSECHAT_DB_LAYOUT=separate, also create both databases below.
-- CREATE DATABASE IF NOT EXISTS closechat_keys CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
-- CREATE DATABASE IF NOT EXISTS closechat_audit CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
