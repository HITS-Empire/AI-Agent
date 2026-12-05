-- Выполняется один раз при первом старте пустого тома postgres.
-- Отдельные базы: litellm (ключи, spend logs шлюза) и assistant (память, сессии, задачи).
CREATE DATABASE litellm;
CREATE DATABASE assistant;

\connect assistant
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
