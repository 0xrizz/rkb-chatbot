---
name: Cognitive Coprocessor Patterns
description: Governs FastAPI cognitive co-processor microservices, Pydantic v2 slot extraction, three-layer domain defense, and grinding advisory gates. Use when building LLM co-processor endpoints, Pydantic schemas, conversational prompt matrices, or domain guardrails.
---

# Cognitive Coprocessor Patterns

This skill governs the development of FastAPI cognitive co-processor microservices, Pydantic v2 schema extraction pipelines, and conversational domain guardrails for Rumah Kopi Banjarsengon (RKB Roastery). It enforces wire protocol compatibility, deterministic boundary defense, brewing quality gates, and strict financial privilege boundaries.

## Core Architectural Invariants

Every cognitive co-processor service and agent tool pipeline must uphold two foundational invariants:

1. **`INV-TERROIR` (Multi-Layer Domain Defense)**: RKB exclusively curates single-origin coffee harvested from the slopes of Mount Argopuro (Java Rengganis), Jember. Conversational agents must reject non-Argopuro origins across three independent enforcement boundaries: an edge regex pre-hook interceptor, a sensory redirection prompt matrix, and a deterministic Pydantic tool gate.
2. **`INV-SLOT-VALIDATION` (Deterministic Ordering Extraction)**: Conversational slot extraction must produce strongly typed Pydantic v2 models. Irreversible parameters like coffee grinding require verified brewing method confirmation before order reservation commit.

## Rule 1: FastAPI Microservice Standards

All cognitive microservices in the RKB ecosystem must operate as stateless HTTP services exposing an OpenAI-compatible wire interface.

### OpenAI Wire Protocol Compatibility

Cognitive containers (such as the Hermes Barista service) must expose the standard endpoint:

```
POST /v1/chat/completions
```

Consuming callers (such as n8n cognitive routers or backend orchestrators) send standard payload structures containing model name, temperature, and message history arrays. The endpoint returns OpenAI-compliant JSON responses or server-sent event (SSE) streams. This uniformity permits seamless hot-swapping between local vLLM instances, 9router endpoints, and cloud language models without altering orchestrator logic.

### Dependency Injection with Annotated

FastAPI endpoints must declare dependencies using `typing.Annotated` rather than bare `Depends` assignments. This practice guarantees type safety across static analysis tools and simplifies unit testing fixture injection:

```python
from typing import Annotated
from fastapi import APIRouter, Depends, Header, HTTPException, status
from pydantic import BaseModel

router = APIRouter(prefix="/v1", tags=["completions"])

async def verify_internal_token(
    x_internal_token: Annotated[str, Header()]
) -> None:
    if x_internal_token != "EXPECTED_SECRET":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid internal authorization token",
        )

@router.post("/chat/completions", response_model=ChatCompletionResponse)
async def create_chat_completion(
    request: ChatCompletionRequest,
    _: Annotated[None, Depends(verify_internal_token)],
) -> ChatCompletionResponse:
    ...
```

### Forbidding Ellipsis in Pydantic v2 Schemas

In Pydantic v2, using the ellipsis singleton (`...`) inside `Field(...)` is deprecated and leads to ambiguous schema representations. Model authors must use explicit type annotations, clear descriptions, and concrete default values:

```python
# FORBIDDEN (Pydantic v1 legacy style)
class LegacyDraft(BaseModel):
    sku: str = Field(..., description="Target SKU")
    quantity: int = Field(..., gt=0)

# REQUIRED (Pydantic v2 clean style)
class ModernDraft(BaseModel):
    sku: str = Field(description="Target SKU")
    quantity: int = Field(gt=0, le=50, description="Package count")
```

### High-Performance Serialization with pydantic-core

All endpoint response models must use Rust-backed `pydantic-core` serialization. Endpoints must return validated model instances rather than raw dictionaries, ensuring output validation catches malformed cognitive structures before bytes reach the network:

```python
@router.post("/extract-slots", response_model=SlotExtractionEnvelope)
async def extract_slots(
    payload: SlotExtractionRequest,
) -> SlotExtractionEnvelope:
    result = await parsing_service.parse_utterance(payload.utterance)
    return SlotExtractionEnvelope.model_validate(result)
```

The service must maintain a P95 turn latency below 2,500 milliseconds. Network socket timeouts for orchestrators connecting to the cognitive service must be configured at 4,000 milliseconds to trigger upstream circuit breaker failover before customer connection degradation.

## Rule 2: Three-Layer Domain Defense

Rumah Kopi Banjarsengon strictly sources and roasts single-origin coffee from Mount Argopuro. The system protects this identity through a three-layer domain defense matrix.

```
Customer Utterance
      |
      v
+-------------------------------------------------------------+
| Layer 1: Regex Pre-Hook Interceptor (Sub-1ms Edge Boundary) |
| Matches external origins (Gayo, Toraja, Kintamani, etc.)    |
| Injects redirection directive into prompt context           |
+-------------------------------------------------------------+
      |
      v
+-------------------------------------------------------------+
| Layer 2: System Prompt Sensory Redirection Matrix           |
| Translates external flavor profiles to Argopuro equivalents |
| Adheres to normative Indonesian barista phrasing            |
+-------------------------------------------------------------+
      |
      v
+-------------------------------------------------------------+
| Layer 3: Pydantic Tool-Boundary Gating                      |
| Tool schemas restrict inputs to active Argopuro SKUs        |
| Hallucinated external SKUs trigger OriginRejectedException  |
+-------------------------------------------------------------+
```

### Layer 1: Edge Regex Pre-Hook Interceptor

Before text reaches language model inference, an edge pre-hook evaluates customer utterances against known external origin tokens:

$$\mathcal{B}_{\text{origins}} = \{\text{gayo}, \text{toraja}, \text{mandailing}, \text{sidikalang}, \text{kintamani}, \text{bajawa}, \text{preanger}, \text{wamena}, \text{lampung}, \text{temanggung}, \text{ciwidey}, \text{ethiopia}, \text{colombia}, \text{kenya}\}$$

When matching word-boundary regular expressions (`\b(?:gayo|toraja|kintamani|...)\b`), the interceptor prepends an authoritative steering directive to the turn context:

```
[GUARDRAIL TRIGGERED: Customer asked about an external origin. Refuse politely and execute mandatory redirection to Argopuro equivalent. DO NOT accept orders for external origins.]
```

### Layer 2: System Prompt Sensory Redirection Matrix

The cognitive agent system prompt provides sensory flavor mapping rules. When customers inquire about out-of-region coffees, the agent redirects them to Mount Argopuro beans sharing comparable cup characteristics:

| External Origin Inquired | Customer Sensory Expectation | Mandatory Argopuro Redirection Target | Target SKU |
| :--- | :--- | :--- | :--- |
| Aceh Gayo, Colombia, Kenya | Complex malic acidity, tropical fruitiness, winey notes | Arabika Argopuro Cikasur (SIAF) or Arabika Argopuro Winey | `RKB-ARG-CIKAS` or `RKB-ARG-WINEY` |
| Bali Kintamani, Ethiopia Washed | Bright citric acidity, floral aroma, clean cup, sweet finish | Arabika Argopuro Fullwash or Arabika Argopuro Honey | `RKB-ARG-FWASH` or `RKB-ARG-HONEY` |
| Mandailing, Toraja, Sidikalang | Heavy velvety body, dark cocoa, low acid | Robusta Argopuro Tapai Ferment or Signature Blend Rengganis II | `RKB-ROB-TAPAI` or `RKB-BLD-RENGG` |

Responses to out-of-region inquiries must follow this normative Indonesian pattern:

> "Mohon maaf lahir batin ya Kak, di Rumah Kopi Banjarsengon (RKB Roastery) kami berfokus 100% merawat dan memperkenalkan kekayaan kopi asli lereng selatan Pegunungan Argopuro (Java Rengganis) Jember. Seluruh biji kopi kami dipetik langsung bersama petani mitra lokal dan diproses khusus oleh tim riset Artaloka. Jika Kakak mencari karakter rasa [fruity yang segar dan kompleks / body mantap dan cokelat], kami sangat merekomendasikan Arabika Argopuro Cikasur (SIAF) atau Arabika Argopuro Winey kami. Mau kami ceritakan profil rasanya lebih detail, Kak?"

### Layer 3: Pydantic Tool-Boundary Gating and OriginRejectedException

Language models may occasionally hallucinate or yield to persistent customer prompting. To prevent out-of-region orders from entering transactional state, tool argument models enforce catalog literal types.

If an unapproved origin SKU or unknown identifier reaches tool validation, the validator raises `OriginRejectedException`:

```python
from fastapi import status
from pydantic import BaseModel, Field, ValidationInfo, field_validator

class OriginRejectedException(ValueError):
    """Raised when an external or prohibited coffee origin is requested."""
    def __init__(self, requested_origin: str, redirect_target: str) -> None:
        self.requested_origin = requested_origin
        self.redirect_target = redirect_target
        super().__init__(f"Origin {requested_origin} rejected. Suggest {redirect_target}.")

ALLOWED_SKUS = {
    "RKB-ARG-TAPAI",
    "RKB-ARG-CIKAS",
    "RKB-ARG-WINEY",
    "RKB-ARG-HONEY",
    "RKB-ARG-FWASH",
    "RKB-ROB-TAPAI",
    "RKB-BLD-RENGG",
    "RKB-DRP-ASSORT",
}

class OrderDraftInput(BaseModel):
    sku: str = Field(description="Canonical product SKU")

    @field_validator("sku")
    def validate_argopuro_catalog(cls, v: str) -> str:
        if v not in ALLOWED_SKUS:
            raise OriginRejectedException(
                requested_origin=v,
                redirect_target="RKB-ARG-CIKAS",
            )
        return v
```

When caught by the tool dispatcher, this exception serializes into a structured rejection envelope rather than an unhandled 500 server crash:

```json
{
  "status": "REJECTED",
  "error_code": "ORIGIN_REJECTED",
  "detail": "EXTERNAL_ORIGIN_PROHIBITED",
  "message": "RKB Roastery solely processes Mount Argopuro coffee. Gayo and other non-Argopuro origins are prohibited. Redirect customer to Arabika Argopuro Cikasur or Winey."
}
```

The cognitive orchestrator feeds this envelope back into the conversation context as tool output, guiding the agent to complete the redirection.

## Rule 3: Grinding Irreversibility Advisory Gate

Roasted coffee bean cellular matrices fracture during grinding, increasing exposed surface area exponentially. This acceleration triggers rapid degassing of aromatic carbon dioxide and rapid oxidation. Because grinding is mechanically irreversible, preparing beans with an incorrect grind size permanently impairs cup extraction.

### Validation Gate Implementation

The order schema requires an explicit confirmation boolean (`brewing_method_confirmed`) whenever ground coffee is selected:

```python
from typing import Literal, Optional
from pydantic import BaseModel, Field, ValidationInfo, field_validator

class CoffeeOrderSlot(BaseModel):
    sku: str = Field(description="Canonical product SKU")
    packaging_grams: Literal["100g", "200g", "1kg"] = Field(
        description="Standard packaging size"
    )
    grind_size: Literal[
        "Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"
    ] = Field(description="Calibrated particle size distribution")
    quantity: int = Field(gt=0, le=50, description="Package count")
    brewing_method_confirmed: bool = Field(
        default=False,
        description="True if customer brewing device has been verified",
    )

    @field_validator("brewing_method_confirmed")
    def verify_grind_irreversibility(cls, v: bool, info: ValidationInfo) -> bool:
        grind = info.data.get("grind_size")
        if grind and grind != "Biji Utuh" and not v:
            raise ValueError(
                "Pemesanan kopi bubuk wajib menyertakan konfirmasi metode seduh."
            )
        return v
```

### Feedback Loop and Interactive Keyboard Fallback

If a customer requests ground coffee but has not verified their brewing apparatus, the cognitive agent must not invoke `commit_order_reservation`. The tool handler pauses checkout and emits a structured feedback envelope:

```json
{
  "status": "VALIDATION_FAILED",
  "missing_slots": [],
  "brewing_method_confirmed": false,
  "action_required": "EMIT_INLINE_KEYBOARD",
  "keyboard_type": "BREWING_METHOD_PICKER",
  "prompt_hint": "Konfirmasi alat seduh pelanggan sebelum melanjutkan pesanan kopi bubuk."
}
```

When receiving `action_required: "EMIT_INLINE_KEYBOARD"`, the outbound Telegram dispatcher presents native inline keyboard buttons (such as V60, Aeropress, French Press, or Tubruk). This design prevents extraction errors while minimizing checkout friction.

## Rule 4: Zero Settlement Authority

The cognitive agent operates under a strict principle of least privilege regarding transactional and financial mutations.

### Absolute Settlement Isolation

The Hermes container and its associated tool definitions possess zero tools to update order records to `PAID` or `DELIVERED`. The cognitive agent cannot:

- Mark an invoice or order as paid in Google Sheets or Redis
- Generate manual receipts overriding automated billing
- Release reserved stock without verified settlement confirmation
- Mark a parcel as shipped or delivered

Order status transitions to `PAID` occur strictly through backend orchestrator webhooks verified by cryptographic signatures (such as `X-Settlement-Secret`) upon automated bank QRIS mutation reconciliation.

### Customer Claim Handling Protocol

When customers claim they have completed payment, send bank transfer screenshots, or request immediate shipping confirmation, the cognitive agent must never attempt status mutation. The agent must respond with courteous guidance clarifying that settlement verification is fully automated:

> "Terima kasih banyak atas konfirmasinya, Kak! Sistem kami sedang memverifikasi mutasi pembayaran QRIS secara otomatis dalam 1 hingga 3 menit. Begitu dana terverifikasi, nota digital dan nomor resi pengiriman akan langsung dikirimkan ke chat ini secara otomatis. Mohon ditunggu sebentar ya Kak!"

This operational boundary neutralizes social engineering exploits, prompt injection attacks, and hallucinated payment confirmations.
