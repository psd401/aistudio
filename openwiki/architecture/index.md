# Files

- [System Architecture & Design Patterns](overview.md) - Layered architecture of the Next.js 16 App Router application (presentation, server actions, lib services and adapters, AI provider factory, auth and Edge middleware boundary) and how it runs on ECS Fargate with Aurora PostgreSQL.
- [Streaming Architecture & SSE Keep-Alive](streaming.md) - SSE streaming infrastructure with keep-alive frames for long-running AI turns, preventing ALB idle timeout disconnections during reasoning phases.
