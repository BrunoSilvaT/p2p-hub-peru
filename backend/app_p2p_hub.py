from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
import sqlite3
import psycopg2
from psycopg2.extras import DictCursor
import json
import httpx
import asyncio
import io
import csv
import hashlib
import hmac
import logging
import os
import time
import unicodedata
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
from pydantic import BaseModel, Field, ValidationError
from typing import List, Optional, Dict, Literal
from datetime import datetime, timedelta, timezone
from dotenv import load_dotenv
from google import genai
from google.genai.errors import APIError

load_dotenv(dotenv_path=Path(__file__).resolve().with_name(".env"))

app = FastAPI(title="P2P Hub Peru - Premium Scanner")
logger = logging.getLogger(__name__)

# Configuración de CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configuración de la base de datos
DB_REGISTRO = str(Path(__file__).resolve().parent.parent / "registro_p2p.db")
DATABASE_URL = os.getenv("DATABASE_URL")
DATABASE_ERRORS = (sqlite3.Error, psycopg2.Error)


class DatabaseConnection:
    def __init__(self):
        self.is_postgres = bool(DATABASE_URL)
        if self.is_postgres:
            self.connection = psycopg2.connect(DATABASE_URL)
        else:
            self.connection = sqlite3.connect(DB_REGISTRO)
            self.connection.row_factory = sqlite3.Row

    @property
    def row_factory(self):
        return getattr(self.connection, "row_factory", None)

    @row_factory.setter
    def row_factory(self, value):
        if not self.is_postgres:
            self.connection.row_factory = value

    def execute(self, query, parameters=()):
        if self.is_postgres:
            cursor = self.connection.cursor(cursor_factory=DictCursor)
            cursor.execute(query.replace("?", "%s"), parameters)
            return cursor
        return self.connection.execute(query, parameters)

    def cursor(self):
        if self.is_postgres:
            return self.connection.cursor(cursor_factory=DictCursor)
        return self.connection.cursor()

    def __enter__(self):
        return self

    def __exit__(self, exception_type, exception, traceback):
        if exception_type is None:
            self.connection.commit()
        else:
            self.connection.rollback()

    def close(self):
        self.connection.close()


def db_connect():
    return DatabaseConnection()


BANCO_CANALES = {
    "BCP": ("Banco de Crédito", ("bcp", "bancodecredito", "bancodecreditodelperu")),
    "Interbank": ("Interbank", ("interbank",)),
    "BBVA": ("BBVA", ("bbva", "bbvaperu")),
    "Yape": ("Yape", ("yape",)),
}

# Los 13 Métodos de pago exactos solicitados
METODOS_PAGO_PERU = [
    "BancoDeCredito", "CreditBankofPeru", "Interbank", "BBVAPeru", 
    "Yape", "Plin", "ScotiabankPeru", "BanBif", "Ligo", 
    "LemonCashPeru", "Global66", "BANK", "SpecificBankTransfer"
]

def init_db():
    with closing(db_connect()) as conn, conn:
        conn.execute('''
            CREATE TABLE IF NOT EXISTS operaciones (
                id TEXT PRIMARY KEY,
                fecha TEXT,
                tipo TEXT,
                monto_fiat REAL,
                monto_crypto REAL,
                precio REAL,
                itf REAL,
                metodo_pago TEXT,
                estado TEXT
            )
        ''')
        conn.execute('''
            CREATE TABLE IF NOT EXISTS saldos_bancos (
                banco TEXT PRIMARY KEY,
                saldo_inicial REAL NOT NULL DEFAULT 0,
                saldo_disponible REAL NOT NULL DEFAULT 0,
                itf_acumulado REAL NOT NULL DEFAULT 0
            )
        ''')
        conn.execute('''
            CREATE TABLE IF NOT EXISTS movimientos_bancarios (
                order_id TEXT PRIMARY KEY,
                banco TEXT NOT NULL,
                cambio_saldo REAL NOT NULL,
                itf REAL NOT NULL
            )
        ''')
        conn.execute('''
            CREATE TABLE IF NOT EXISTS anuncios_protegidos (
                tipo TEXT PRIMARY KEY,
                precio REAL
            )
        ''')
        history_id_type = "BIGSERIAL PRIMARY KEY" if conn.is_postgres else "INTEGER PRIMARY KEY AUTOINCREMENT"
        history_ts_type = "TIMESTAMPTZ NOT NULL" if conn.is_postgres else "TEXT NOT NULL"
        history_number_type = "DOUBLE PRECISION" if conn.is_postgres else "REAL"
        conn.execute(f'''
            CREATE TABLE IF NOT EXISTS p2p_price_history (
                id {history_id_type},
                ts {history_ts_type},
                asset TEXT NOT NULL,
                amount_pen {history_number_type} NOT NULL,
                best_buy {history_number_type} NOT NULL,
                best_sell {history_number_type} NOT NULL,
                spread_net_pct {history_number_type} NOT NULL
            )
        ''')
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_p2p_price_history_asset_amount_ts "
            "ON p2p_price_history (asset, amount_pen, ts)"
        )
        for bank in BANCO_CANALES:
            conn.execute(
                "INSERT INTO saldos_bancos (banco) VALUES (?) ON CONFLICT (banco) DO NOTHING",
                (bank,),
            )

init_db()

def calcular_itf(monto: float) -> float:
    """Calcula el ITF (0.005%) si el monto es >= 1000 PEN"""
    if monto >= 1000:
        return round(monto * 0.00005, 2)
    return 0.0

class P2PAd(BaseModel):
    adv_id: str
    advertiser_name: str
    price: float
    min_amount: float
    max_amount: float
    payment_methods: List[str]
    itf_estimado: float


class SaldoInicialRequest(BaseModel):
    banco: str
    saldo_inicial: Decimal


class ProtectedAdsRequest(BaseModel):
    COMPRA: Optional[float] = None
    VENTA: Optional[float] = None


class SmallOrderScanRequest(BaseModel):
    amount: Decimal = Field(default=Decimal("50"), ge=30, le=50000)
    pay_types: List[str] = Field(default_factory=list)
    include_unverified: bool = True


class P2PAnalysisRequest(BaseModel):
    amount: Decimal = Field(default=Decimal("50"), ge=30, le=50000)
    pay_types: List[str] = Field(default_factory=list, max_length=3)
    include_unverified: bool = True
    capital: Decimal = Field(default=Decimal("300"), gt=0, le=1000000)
    commission_pct: Decimal = Field(default=Decimal("0.50"), ge=0, le=5)
    active_buy_price: Optional[Decimal] = Field(default=None, gt=0)
    active_sell_price: Optional[Decimal] = Field(default=None, gt=0)


class P2PAnalysisResponse(BaseModel):
    accion: Literal["MANTENER", "SUBIR_COMPRA", "BAJAR_COMPRA", "ESPERAR"]
    precio_compra_sugerido: float = Field(ge=0)
    precio_venta_sugerido: float = Field(ge=0)
    posicion_estimada_compra: int = Field(ge=0)
    posicion_estimada_venta: int = Field(ge=0)
    ganancia_neta_vuelta: float
    razon: str = Field(min_length=1, max_length=500)


# Lógica del Escáner de Binance
BINANCE_P2P_URL = "https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search"
BINANCE_C2C_HISTORY_URL = "https://api.binance.com/sapi/v1/c2c/orderMatch/listUserOrderHistory"
PEN_STABLECOIN_PRICE_MIN = Decimal("3.30")
PEN_STABLECOIN_PRICE_MAX = Decimal("3.70")
PEN_RADAR_PRICE_MIN = Decimal("3.40")
PEN_RADAR_PRICE_MAX = Decimal("3.55")
MAKER_FEE_PCT = Decimal("0.50")
SMALL_ORDER_SCAN_CACHE_SECONDS = 15
small_order_scan_cache = {}
small_order_scan_locks = {}
BINANCE_PAY_TYPES = {
    "BancoDeCredito": ["BancoDeCredito", "BCP"],
    "Interbank": ["Interbank"],
    "BBVAPeru": ["BBVAPeru", "BBVA"],
    "ScotiabankPeru": ["ScotiabankPeru", "Scotiabank"],
    "BanBif": ["BanBif"],
    "Yape": ["Yape"],
    "Plin": ["Plin"],
    "Agora": ["Agora"],
    "Prex": ["Prex"],
    "Ligo": ["Ligo"],
    "BIM": ["BIM"],
    "Tunki": ["Tunki"],
    "CajaArequipa": ["CajaArequipa", "Caja Arequipa"],
}


def to_decimal(value) -> Decimal:
    return Decimal(str(value or 0))


def net_margin_per_unit(buy_price: Decimal, sell_price: Decimal, fee_pct: Decimal) -> Decimal:
    fee_per_side = Decimal(str(fee_pct)) / Decimal("200")
    return (
        sell_price * (Decimal("1") - fee_per_side)
        - buy_price * (Decimal("1") + fee_per_side)
    )


def itf_decimal(amount: Decimal) -> Decimal:
    if amount >= Decimal("1000"):
        return (amount * Decimal("0.00005")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return Decimal("0")


def order_history_rows(result):
    rows = result.get("data", []) if isinstance(result, dict) else None
    if isinstance(rows, dict):
        rows = rows.get("list", rows.get("orderList", []))
    if not isinstance(rows, list):
        raise HTTPException(status_code=502, detail="Formato de historial de Binance no válido")
    return rows


def order_total_fiat(order) -> Decimal:
    if order.get("totalPrice") is not None:
        return to_decimal(order["totalPrice"])
    return to_decimal(order.get("amount")) * to_decimal(order.get("unitPrice"))


def order_payment_methods(order) -> str:
    methods = order.get("payMethodName") or order.get("payMethod") or []
    if not isinstance(methods, list):
        methods = [methods]
    return ", ".join(
        str(method.get("payMethodName") or method.get("tradeMethodName") or method)
        if isinstance(method, dict) else str(method)
        for method in methods
    )


def payment_method_names(order) -> List[str]:
    methods = order.get("payMethodName") or order.get("payMethod") or []
    if not isinstance(methods, list):
        methods = [methods]
    return [
        str(method.get("payMethodName") or method.get("tradeMethodName") or method.get("name") or "")
        if isinstance(method, dict) else str(method)
        for method in methods
    ]


def bank_for_order(order) -> Optional[str]:
    normalized_methods = [
        "".join(
            character
            for character in unicodedata.normalize("NFKD", method.casefold())
            if character.isalnum() and not unicodedata.combining(character)
        )
        for method in payment_method_names(order)
    ]
    for bank, (_, aliases) in BANCO_CANALES.items():
        if any(alias in method for alias in aliases for method in normalized_methods):
            return bank
    return None


def order_is_completed(order) -> bool:
    return str(order.get("orderStatus", "")).upper() in {
        "4", "COMPLETED", "SUCCESS", "FINISHED",
    }


def parse_completed_order_count(advertiser) -> int:
    value = advertiser.get("monthOrderCount", advertiser.get("completedOrderCount", 0))
    try:
        return int(float(value or 0))
    except (TypeError, ValueError):
        return 0


BINANCE_REQUEST_INTERVAL_SECONDS = 0.35
PASSIVE_STORE_CACHE_SECONDS = 35
binance_request_lock = asyncio.Lock()
last_binance_request_at = 0.0
passive_store_cache = {}
passive_store_locks = {}
BINANCE_PAYMENT_CODES = {
    "BCP": "CreditBankofPeru",
    "Interbank": "Interbank",
    "BBVA": "BBVABank",
    "Yape": "Yape",
}


def binance_trade_url(asset, trade_type, bank):
    payment_code = BINANCE_PAYMENT_CODES.get(bank)
    if not payment_code:
        return None
    trade_tab = "sell" if trade_type == "SELL" else "buy"
    return (
        f"https://p2p.binance.com/es/trade/{trade_tab}/{asset}"
        f"?{urlencode({'fiat': 'PEN', 'payment': payment_code})}"
    )


def advertiser_profile_url(advertiser_no):
    if not advertiser_no:
        return None
    return (
        "https://p2p.binance.com/es/advertiserDetail?"
        f"{urlencode({'advertiserNo': advertiser_no})}"
    )


async def scan_binance_p2p(
    asset: str = "USDT",
    fiat: str = "PEN",
    trade_type: str = "BUY",
    pay_types: Optional[List[str]] = None,
    countries: Optional[List[str]] = None,
    trans_amount: Optional[float] = None,
    publisher_type=None,
):
    payload = {
        "fiat": fiat,
        "page": 1,
        "rows": 20,
        "tradeType": trade_type,
        "asset": asset,
        "countries": countries or [],
        "proMerchantAds": False,
        "shieldMerchantAds": False,
        "filterType": "all",
        "periods": [],
        "additionalKycVerifyFilter": 0,
        "publisherType": publisher_type,
        "payTypes": pay_types or [],
    }
    if trans_amount is not None:
        payload["transAmount"] = trans_amount

    headers = {
        "Origin": "https://p2p.binance.com",
        "Referer": "https://p2p.binance.com/trade/all-payments/USDC?fiat=PEN",
    }

    async with httpx.AsyncClient(timeout=15.0) as client:
        global last_binance_request_at
        async with binance_request_lock:
            elapsed = time.monotonic() - last_binance_request_at
            if elapsed < BINANCE_REQUEST_INTERVAL_SECONDS:
                await asyncio.sleep(BINANCE_REQUEST_INTERVAL_SECONDS - elapsed)
            last_binance_request_at = time.monotonic()
            response = await client.post(BINANCE_P2P_URL, json=payload, headers=headers)
        if response.status_code != 200:
            logger.warning(
                "Binance P2P respondió HTTP %s para %s/%s %s: %s",
                response.status_code,
                asset,
                fiat,
                trade_type,
                response.text[:300],
            )
            raise HTTPException(
                status_code=502,
                detail=f"Binance P2P respondió HTTP {response.status_code} para {asset}/{fiat}",
            )
        
        data = response.json()
        ads = []
        for item in data.get("data", []):
            adv = item.get("adv", {})
            advertiser = item.get("advertiser", {})
            price = float(adv.get("price"))
            min_amount = float(adv.get("minSingleTransAmount"))
            
            methods = [m.get("tradeMethodName") for m in adv.get("tradeMethods", [])]
            
            ads.append({
                "adv_id": adv.get("advNo"),
                "advNo": adv.get("advNo"),
                "advertiserNo": (
                    advertiser.get("userNo")
                    or advertiser.get("advertiserNo")
                    or adv.get("advertiserNo")
                ),
                "advertiser_name": advertiser.get("nickName"),
                "price": price,
                "min_amount": min_amount,
                "max_amount": float(adv.get("maxSingleTransAmount")),
                "surplus_amount": float(adv.get("surplusAmount") or 0),
                "time_limit_min": adv.get("payTimeLimit"),
                "status": "ACTIVO",
                "payment_methods": methods,
                "completed_orders": parse_completed_order_count(advertiser),
                "itf_estimado": calcular_itf(min_amount)
            })
        return ads


telegram_alert_cooldowns = {}


async def send_telegram_alert(message):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    chat_id = os.getenv("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        return False

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(
                f"https://api.telegram.org/bot{token}/sendMessage",
                json={"chat_id": chat_id, "text": message},
            )
            response.raise_for_status()
    except httpx.HTTPError:
        logger.exception("No se pudo enviar la alerta a Telegram")
        return False
    return True


async def send_cooled_telegram_alert(alert_key, message):
    now = time.monotonic()
    last_sent = telegram_alert_cooldowns.get(alert_key, 0)
    if now - last_sent < 300:
        return
    if await send_telegram_alert(message):
        telegram_alert_cooldowns[alert_key] = now


async def monitor_market():
    while True:
        try:
            signal = await radar_senal_automatica()
            if signal["signal"] == "COMPRAR":
                await send_cooled_telegram_alert(
                    "oportunidad_rentable",
                    (
                        "Oportunidad rentable en Binance P2P Perú\n"
                        f"Señal: {signal['signal']} {signal['signal_asset']} ({signal['signal_mode']}) · "
                        f"Spread neto: {signal['spread_neto_pct']:.3f}%\n"
                        f"Compra {signal['buy_bank']} a S/ {signal['buy_price']:.3f} · "
                        f"Venta {signal['sell_bank']} a S/ {signal['sell_price']:.3f}\n"
                        f"Ganancia estimada por S/ {signal['capital_vuelta']:.2f}: "
                        f"S/ {signal['ganancia_vuelta']:.2f}"
                    ),
                )

            with closing(db_connect()) as conn:
                protected_ads = conn.execute(
                    "SELECT tipo, precio FROM anuncios_protegidos WHERE precio IS NOT NULL"
                ).fetchall()
            prices = {row["tipo"]: row["precio"] for row in protected_ads}
            for tipo in ("COMPRA", "VENTA"):
                fixed_price = prices.get(tipo)
                market_price = signal["compra_precio"] if tipo == "COMPRA" else signal["venta_precio"]
                is_danger = fixed_price is not None and (
                    market_price < fixed_price - 0.005
                    if tipo == "COMPRA"
                    else market_price > fixed_price + 0.005
                )
                if is_danger:
                    direction = "El mercado bajó" if tipo == "COMPRA" else "El mercado subió"
                    await send_cooled_telegram_alert(
                        f"anuncio_protegido_{tipo}",
                        (
                            f"Anuncio Activo Protegido · {direction}\n"
                            f"Tipo: {tipo} · Tu precio: S/ {fixed_price:.3f} · "
                            f"Mercado: S/ {market_price:.3f}"
                        ),
                    )
        except Exception:
            logger.exception("Error durante el escaneo automático de Binance P2P")
        await asyncio.sleep(30)


@app.on_event("startup")
async def start_market_monitor():
    app.state.market_monitor_task = asyncio.create_task(monitor_market())


@app.on_event("shutdown")
async def stop_market_monitor():
    task = getattr(app.state, "market_monitor_task", None)
    if task:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


def get_last_open_buy():
    with closing(db_connect()) as conn:
        rows = conn.execute(
            """
            SELECT id, fecha, tipo, monto_fiat, monto_crypto, precio, estado
            FROM operaciones
            WHERE UPPER(tipo) IN ('BUY', 'SELL')
              AND UPPER(estado) IN ('4', 'COMPLETED', 'SUCCESS', 'FINISHED')
            ORDER BY fecha ASC, id ASC
            """
        ).fetchall()

    lots = []
    for row in rows:
        order_id, date, trade_type, fiat, crypto, price, _ = row
        quantity = to_decimal(crypto)
        if quantity <= 0:
            continue
        if str(trade_type).upper() == "BUY":
            lots.append({
                "id": order_id,
                "fecha": date,
                "monto_fiat": to_decimal(fiat),
                "monto_crypto": quantity,
                "precio": to_decimal(price),
                "remaining": quantity,
            })
        else:
            quantity_to_close = quantity
            for lot in lots:
                used = min(lot["remaining"], quantity_to_close)
                lot["remaining"] -= used
                quantity_to_close -= used
                if quantity_to_close <= 0:
                    break

    for lot in reversed(lots):
        if lot["remaining"] > 0:
            return lot
    return None


def bank_ads(ad_list, bank):
    aliases = {
        "".join(
            character
            for character in unicodedata.normalize("NFKD", alias.casefold())
            if character.isalnum() and not unicodedata.combining(character)
        )
        for alias in next(
            (aliases for name, (_, aliases) in BANCO_CANALES.items() if name == bank),
            (bank,),
        )
    }
    return [
        ad for ad in ad_list
        if any(
            "".join(
                character
                for character in unicodedata.normalize("NFKD", method.casefold())
                if character.isalnum() and not unicodedata.combining(character)
            ) in aliases
            for method in ad["payment_methods"]
        )
    ]


def ad_bank_name(ad):
    normalized_methods = [
        "".join(
            character
            for character in unicodedata.normalize("NFKD", str(method).casefold())
            if character.isalnum() and not unicodedata.combining(character)
        )
        for method in ad.get("payment_methods", [])
    ]
    for bank, (_, aliases) in BANCO_CANALES.items():
        if any(alias in method for alias in aliases for method in normalized_methods):
            return bank
    methods = ad.get("payment_methods", [])
    return str(methods[0]) if methods else "Binance P2P"


async def evaluar_tienda_pasiva(
    asset,
    min_amount,
    fee_pct=MAKER_FEE_PCT,
    min_order_amount=30,
    books=None,
):
    lock = passive_store_locks.setdefault(asset, asyncio.Lock())
    async with lock:
        return await _evaluar_tienda_pasiva(
            asset,
            min_amount,
            fee_pct=fee_pct,
            min_order_amount=min_order_amount,
            books=books,
        )


async def _evaluar_tienda_pasiva(
    asset,
    min_amount,
    fee_pct=MAKER_FEE_PCT,
    min_order_amount=30,
    books=None,
):
    trade_amount = Decimal(str(min_amount))
    minimum_ad_amount = Decimal(str(min_order_amount))
    cache_key = (asset, str(trade_amount), str(fee_pct), str(minimum_ad_amount))
    cached_entry = passive_store_cache.get(cache_key)
    cache_age = (
        time.monotonic() - cached_entry["saved_at"]
        if cached_entry else None
    )
    if (
        asset != "USDT"
        and books is None
        and cached_entry
        and cache_age < PASSIVE_STORE_CACHE_SECONDS
    ):
        return {
            **cached_entry["store"],
            "cached": True,
            "stale": False,
            "cache_age_seconds": round(cache_age, 1),
        }

    empty_store = {
        "asset": asset,
        "available": False,
        "buy_price": None,
        "buy_bank": None,
        "buy_advNo": None,
        "buy_advertiserNo": None,
        "buy_binance_url": None,
        "buy_perfil_url": None,
        "sell_price": None,
        "sell_bank": None,
        "sell_advNo": None,
        "sell_advertiserNo": None,
        "sell_binance_url": None,
        "sell_perfil_url": None,
        "buy_position": None,
        "spread_net": None,
        "net_profit_vuelta": None,
        "error": "Sin liquidez en PEN",
    }
    if trade_amount <= 0:
        raise ValueError("min_amount debe ser mayor que cero")

    if books is None:
        books = await asyncio.gather(
            scan_binance_p2p(asset=asset, fiat="PEN", trade_type="SELL"),
            scan_binance_p2p(asset=asset, fiat="PEN", trade_type="BUY"),
            return_exceptions=True,
        )
    elif isinstance(books, dict):
        books = (books.get("SELL", []), books.get("BUY", []))

    failed_books = [book for book in books if isinstance(book, Exception)]
    if failed_books:
        error = "; ".join(str(book) for book in failed_books)
        logger.warning("No se pudieron consultar ambos libros para %s/PEN: %s", asset, error)
        rate_limited = any(
            isinstance(book, HTTPException)
            and (
                book.status_code == 429
                or "HTTP 429" in str(book.detail)
            )
            for book in failed_books
        )
        if rate_limited and cached_entry and cached_entry["store"].get("available"):
            return {
                **cached_entry["store"],
                "cached": True,
                "stale": True,
                "cache_age_seconds": round(cache_age, 1),
            }
        return {**empty_store, "error": error}

    def eligible_ads(ads):
        return [
            ad for ad in ads
            if Decimal(str(ad["min_amount"])) <= trade_amount
            and Decimal(str(ad["max_amount"])) >= minimum_ad_amount
            and PEN_STABLECOIN_PRICE_MIN <= Decimal(str(ad["price"])) <= PEN_STABLECOIN_PRICE_MAX
        ]

    buy_book = sorted(
        eligible_ads(books[0]),
        key=lambda ad: Decimal(str(ad["price"])),
    )
    sell_book = sorted(
        eligible_ads(books[1]),
        key=lambda ad: Decimal(str(ad["price"])),
        reverse=True,
    )
    if asset == "FDUSD" and not buy_book and sell_book:
        sell_ad = sell_book[0]
        sell_price = Decimal(str(sell_ad["price"]))
        buy_price = (sell_price - Decimal("0.045")).quantize(
            Decimal("0.001"),
            rounding=ROUND_HALF_UP,
        )
        if (
            not PEN_STABLECOIN_PRICE_MIN <= sell_price <= PEN_STABLECOIN_PRICE_MAX
            or not PEN_STABLECOIN_PRICE_MIN <= buy_price <= PEN_STABLECOIN_PRICE_MAX
        ):
            return empty_store
        spread_net = (
            (sell_price - buy_price) / buy_price * Decimal("100")
        ) - Decimal(str(fee_pct))
        profit = trade_amount / buy_price * net_margin_per_unit(
            buy_price, sell_price, fee_pct
        )
        result = {
            "asset": asset,
            "available": True,
            "buy_price": float(buy_price),
            "buy_bank": "Libro vacío (Sé el 1ro)",
            "buy_advNo": None,
            "buy_advertiserNo": None,
            "buy_binance_url": None,
            "buy_perfil_url": None,
            "sell_price": float(sell_price),
            "sell_bank": ad_bank_name(sell_ad),
            "sell_advNo": sell_ad.get("advNo"),
            "sell_advertiserNo": sell_ad.get("advertiserNo"),
            "sell_binance_url": binance_trade_url(
                asset, "BUY", ad_bank_name(sell_ad)
            ),
            "sell_perfil_url": advertiser_profile_url(
                sell_ad.get("advertiserNo")
            ),
            "buy_position": None,
            "spread_net": float(spread_net),
            "net_profit_vuelta": float(profit.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
            "error": None,
            "cached": False,
            "stale": False,
        }
        passive_store_cache[cache_key] = {
            "saved_at": time.monotonic(),
            "store": result,
        }
        return result

    is_third_stablecoin = asset in {"FDUSD", "DAI", "U"}
    if is_third_stablecoin:
        if not buy_book or not sell_book:
            return empty_store
        buy_position_index = min(5, len(buy_book) - 1)
        sell_position_index = min(1, len(sell_book) - 1)
        buy_positions = (buy_position_index + 1,)
    else:
        if len(buy_book) < 8 or len(sell_book) < 2:
            return empty_store
        sell_position_index = 1
        buy_positions = range(6, 9)

    sell_ad = sell_book[sell_position_index]
    sell_price = Decimal(str(sell_ad["price"]))
    if not PEN_STABLECOIN_PRICE_MIN <= sell_price <= PEN_STABLECOIN_PRICE_MAX:
        return empty_store
    purchase_candidates = []
    for position in buy_positions:
        buy_price = Decimal(str(buy_book[position - 1]["price"]))
        if not PEN_RADAR_PRICE_MIN <= buy_price <= PEN_RADAR_PRICE_MAX:
            continue
        spread_net = ((sell_price - buy_price) / buy_price * Decimal("100")) - Decimal(str(fee_pct))
        purchase_candidates.append((spread_net, position, buy_price, buy_book[position - 1]))
    if not purchase_candidates:
        return {**empty_store, "error": "No hay precios válidos en las posiciones 6-8"}

    spread_net, position, buy_price, buy_ad = max(
        purchase_candidates,
        key=lambda candidate: candidate[0],
    )
    profit = trade_amount / buy_price * net_margin_per_unit(
        buy_price, sell_price, fee_pct
    )
    result = {
        "asset": asset,
        "available": True,
        "buy_price": float(buy_price),
        "buy_bank": ad_bank_name(buy_ad),
        "buy_advNo": buy_ad.get("advNo"),
        "buy_advertiserNo": buy_ad.get("advertiserNo"),
        "buy_binance_url": binance_trade_url(
            asset, "SELL", ad_bank_name(buy_ad)
        ),
        "buy_perfil_url": advertiser_profile_url(
            buy_ad.get("advertiserNo")
        ),
        "sell_price": float(sell_price),
        "sell_bank": ad_bank_name(sell_ad),
        "sell_advNo": sell_ad.get("advNo"),
        "sell_advertiserNo": sell_ad.get("advertiserNo"),
        "sell_binance_url": binance_trade_url(
            asset, "BUY", ad_bank_name(sell_ad)
        ),
        "sell_perfil_url": advertiser_profile_url(
            sell_ad.get("advertiserNo")
        ),
        "buy_position": position,
        "spread_net": float(spread_net),
        "net_profit_vuelta": float(profit.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "error": None,
        "cached": False,
        "stale": False,
    }
    if asset != "USDT":
        passive_store_cache[cache_key] = {
            "saved_at": time.monotonic(),
            "store": result,
        }
    return result


@app.get("/")
async def root():
    return {"status": "online", "market": "Peru"}


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/anuncios-protegidos")
async def save_protected_ads(request: ProtectedAdsRequest):
    try:
        with closing(db_connect()) as conn, conn:
            for tipo in ("COMPRA", "VENTA"):
                price = getattr(request, tipo)
                if price is not None and price <= 0:
                    raise HTTPException(status_code=422, detail="El precio protegido debe ser mayor que cero")
                conn.execute(
                    """
                    INSERT INTO anuncios_protegidos (tipo, precio)
                    VALUES (?, ?)
                    ON CONFLICT (tipo) DO UPDATE SET precio = EXCLUDED.precio
                    """,
                    (tipo, price),
                )
    except DATABASE_ERRORS as exc:
        raise HTTPException(status_code=500, detail="No se pudieron guardar los anuncios protegidos") from exc
    return {"COMPRA": request.COMPRA, "VENTA": request.VENTA}

@app.get("/mercado/radar-peru")
async def get_radar():
    """Escaneo rápido de los principales bancos"""
    results = {}
    for banco in ["BancoDeCredito", "Interbank", "BBVAPeru"]:
        ads = await scan_binance_p2p(pay_types=[banco])
        results[banco] = ads[:3] if ads else []
    return results

@app.get("/scan", response_model=List[P2PAd])
async def get_scan(trade_type: str = "BUY", asset: str = "USDT", banco: Optional[str] = None):
    pay_types = [banco] if banco else []
    return await scan_binance_p2p(asset=asset, trade_type=trade_type, pay_types=pay_types)


@app.get("/radar/senal-automatica")
@app.get("/api/radar")
async def radar_senal_automatica(
    min_yape: float = 100.0,
    min_bancos: float = 1000.0,
    capital_vuelta: float = 300.0,
):
    capital = Decimal(str(capital_vuelta))
    fee_percent = MAKER_FEE_PCT
    if not capital.is_finite() or capital <= 0:
        raise HTTPException(status_code=422, detail="El capital de vuelta debe ser mayor que cero")
    binance_banks = {
        "BCP": "BancoDeCredito",
        "Interbank": "Interbank",
        "BBVA": "BBVAPeru",
        "Yape": "Yape",
    }
    costs_rate = fee_percent / Decimal("100")
    mill = Decimal("0.001")
    min_yape_amount = Decimal(str(min_yape))
    min_bank_amount = Decimal(str(min_bancos))

    async def scan_asset(asset):
        scan_keys = [
            (bank, side, binance_bank)
            for bank, binance_bank in binance_banks.items()
            for side in ("SELL", "BUY")
        ]
        results = await asyncio.gather(
            *(
                scan_binance_p2p(asset=asset, trade_type=side, pay_types=[binance_bank])
                for _, side, binance_bank in scan_keys
            ),
            return_exceptions=True,
        )
        eligible = {}
        raw_books = {"SELL": [], "BUY": []}
        seen_advertisements = {"SELL": set(), "BUY": set()}
        for (bank, side, _), ads in zip(scan_keys, results):
            eligible.setdefault(bank, {})[side] = []
            if isinstance(ads, Exception):
                continue
            for ad in ads:
                ad_id = ad.get("adv_id")
                if ad_id not in seen_advertisements[side]:
                    raw_books[side].append(ad)
                    if ad_id is not None:
                        seen_advertisements[side].add(ad_id)
            minimum_amount = min_yape_amount if bank == "Yape" else min_bank_amount
            filtered_ads = [
                ad for ad in ads
                if Decimal(str(ad["min_amount"])) >= minimum_amount
                and PEN_STABLECOIN_PRICE_MIN <= Decimal(str(ad["price"])) <= PEN_STABLECOIN_PRICE_MAX
            ]
            eligible[bank][side] = bank_ads(filtered_ads, bank)
        return eligible, raw_books

    def get_maker_prices(eligible):
        buy_opportunities = []
        sell_opportunities = []
        for bank, sides in eligible.items():
            public_buy_ads = sorted(
                sides.get("SELL", []),
                key=lambda ad: Decimal(str(ad["price"])),
                reverse=True,
            )
            public_sell_ads = sorted(
                sides.get("BUY", []),
                key=lambda ad: Decimal(str(ad["price"])),
            )
            if public_buy_ads:
                buy_ad = public_buy_ads[min(1, len(public_buy_ads) - 1)]
                maker_buy = (
                    Decimal(str(buy_ad["price"])) + mill
                ).quantize(mill, rounding=ROUND_HALF_UP)
                if PEN_RADAR_PRICE_MIN <= maker_buy <= PEN_RADAR_PRICE_MAX:
                    buy_opportunities.append({
                        "banco": bank,
                        "precio": maker_buy,
                        "ad": buy_ad,
                    })
            if public_sell_ads:
                sell_ad = public_sell_ads[min(1, len(public_sell_ads) - 1)]
                maker_sell = (
                    Decimal(str(sell_ad["price"])) - mill
                ).quantize(mill, rounding=ROUND_HALF_UP)
                if PEN_RADAR_PRICE_MIN <= maker_sell <= PEN_RADAR_PRICE_MAX:
                    sell_opportunities.append({
                        "banco": bank,
                        "precio": maker_sell,
                        "ad": sell_ad,
                    })
        if not buy_opportunities or not sell_opportunities:
            return None
        maker_buy = max(buy_opportunities, key=lambda opportunity: opportunity["precio"])
        maker_sell = min(sell_opportunities, key=lambda opportunity: opportunity["precio"])
        spread_net_pct = (
            (maker_sell["precio"] - maker_buy["precio"])
            / maker_buy["precio"]
            * Decimal("100")
        ) - fee_percent
        return maker_buy, maker_sell, spread_net_pct

    usdt_task, usdc_store, fdusd_store = await asyncio.gather(
        scan_asset("USDT"),
        evaluar_tienda_pasiva(
            "USDC", capital, fee_pct=fee_percent, min_order_amount=capital
        ),
        evaluar_tienda_pasiva(
            "FDUSD", capital, fee_pct=fee_percent, min_order_amount=capital
        ),
        return_exceptions=True,
    )
    if isinstance(usdt_task, Exception):
        logger.warning("No se pudo calcular el arbitraje directo USDT: %s", usdt_task)
        usdt_eligible = {}
        usdt_books = {"SELL": [], "BUY": []}
    else:
        usdt_eligible, usdt_books = usdt_task
    if isinstance(usdc_store, Exception):
        logger.warning("No se pudo evaluar la tienda USDC: %s", usdc_store)
        usdc_store = {"asset": "USDC", "available": False, "error": str(usdc_store)}
    if isinstance(fdusd_store, Exception):
        logger.warning("No se pudo evaluar la tienda FDUSD: %s", fdusd_store)
        fdusd_store = {"asset": "FDUSD", "available": False, "error": str(fdusd_store)}
    usdt_passive_store = await evaluar_tienda_pasiva(
        "USDT",
        capital,
        fee_pct=fee_percent,
        min_order_amount=capital,
        books=usdt_books,
    )

    third_store = fdusd_store
    if not third_store.get("available"):
        try:
            third_store = await evaluar_tienda_pasiva(
                "DAI",
                capital,
                fee_pct=fee_percent,
                min_order_amount=capital,
            )
        except Exception as exc:
            logger.warning("No se pudo evaluar la tienda DAI: %s", exc)
            third_store = {
                "asset": "DAI",
                "available": False,
                "error": str(exc),
            }
        if third_store.get("available"):
            third_store["fallback_for"] = "FDUSD"
    if not third_store.get("available"):
        third_store = {
            **third_store,
            "asset": "FDUSD/DAI",
            "available": False,
        }

    direct_prices = get_maker_prices(usdt_eligible)
    candidates = []
    if direct_prices is not None:
        direct_buy, direct_sell, direct_spread = direct_prices
        direct_profit_vuelta = capital / direct_buy["precio"] * net_margin_per_unit(
            direct_buy["precio"], direct_sell["precio"], fee_percent
        )
        candidates.append({
            "asset": "USDT",
            "mode": "DIRECTO",
            "buy_price": direct_buy["precio"],
            "buy_bank": direct_buy["banco"],
            "buy_advNo": direct_buy["ad"].get("advNo"),
            "buy_advertiserNo": direct_buy["ad"].get("advertiserNo"),
            "buy_binance_url": binance_trade_url(
                "USDT", "SELL", direct_buy["banco"]
            ),
            "buy_perfil_url": advertiser_profile_url(
                direct_buy["ad"].get("advertiserNo")
            ),
            "sell_price": direct_sell["precio"],
            "sell_bank": direct_sell["banco"],
            "sell_advNo": direct_sell["ad"].get("advNo"),
            "sell_advertiserNo": direct_sell["ad"].get("advertiserNo"),
            "sell_binance_url": binance_trade_url(
                "USDT", "BUY", direct_sell["banco"]
            ),
            "sell_perfil_url": advertiser_profile_url(
                direct_sell["ad"].get("advertiserNo")
            ),
            "spread_net": direct_spread,
            "profit_vuelta": direct_profit_vuelta,
        })

    passive_stores = {
        "usdt": usdt_passive_store,
        "usdc": usdc_store,
        "third": third_store,
        "best_alert": None,
    }
    passive_candidates = [
        store for store in (
            passive_stores["usdt"],
            passive_stores["usdc"],
            passive_stores["third"],
        )
        if store.get("available")
    ]
    if passive_candidates:
        best_passive = max(passive_candidates, key=lambda store: store["spread_net"])
        passive_stores["best_alert"] = {
            "asset": best_passive["asset"],
            "spread_net": best_passive["spread_net"],
            "exceeds_threshold": best_passive["spread_net"] > 0.15,
        }
        for store in passive_candidates:
            candidates.append({
                "asset": store["asset"],
                "mode": "PASIVA",
                "buy_price": Decimal(str(store["buy_price"])),
                "buy_bank": store["buy_bank"],
                "buy_advNo": store.get("buy_advNo"),
                "buy_advertiserNo": store.get("buy_advertiserNo"),
                "buy_binance_url": store.get("buy_binance_url"),
                "buy_perfil_url": store.get("buy_perfil_url"),
                "sell_price": Decimal(str(store["sell_price"])),
                "sell_bank": store["sell_bank"],
                "sell_advNo": store.get("sell_advNo"),
                "sell_advertiserNo": store.get("sell_advertiserNo"),
                "sell_binance_url": store.get("sell_binance_url"),
                "sell_perfil_url": store.get("sell_perfil_url"),
                "spread_net": Decimal(str(store["spread_net"])),
                "profit_vuelta": Decimal(str(store["net_profit_vuelta"])),
            })

    winner = max(candidates, key=lambda candidate: candidate["spread_net"]) if candidates else None
    signal_is_buy = winner is not None and winner["spread_net"] > Decimal("0.15")
    signal = "COMPRAR" if signal_is_buy else "ESPERAR"
    if winner is None:
        winner = {
            "asset": "USDT",
            "mode": "DIRECTO",
            "buy_price": Decimal("0"),
            "buy_bank": "—",
            "buy_advNo": None,
            "buy_advertiserNo": None,
            "buy_binance_url": None,
            "buy_perfil_url": None,
            "sell_price": Decimal("0"),
            "sell_bank": "—",
            "sell_advNo": None,
            "sell_advertiserNo": None,
            "sell_binance_url": None,
            "sell_perfil_url": None,
            "spread_net": Decimal("0"),
            "profit_vuelta": Decimal("0"),
        }

    open_lot = get_last_open_buy()
    base_price = winner["buy_price"]
    fee_per_side = costs_rate / Decimal("2")
    floor_price = base_price * (
        (Decimal("1") + fee_per_side) / (Decimal("1") - fee_per_side)
    )
    profit_vuelta = winner["profit_vuelta"]

    return {
        "signal": signal,
        "signal_asset": winner["asset"],
        "signal_mode": winner["mode"],
        "senal": signal,
        "accion": signal,
        "spread_neto_pct": float(winner["spread_net"]),
        "compra_banco": winner["buy_bank"],
        "compra_precio": float(winner["buy_price"]),
        "venta_banco": winner["sell_bank"],
        "venta_precio": float(winner["sell_price"]),
        "buy_bank": winner["buy_bank"],
        "buy_price": float(winner["buy_price"]),
        "buy_advNo": winner.get("buy_advNo"),
        "buy_advertiserNo": winner.get("buy_advertiserNo"),
        "buy_binance_url": winner.get("buy_binance_url"),
        "buy_perfil_url": winner.get("buy_perfil_url"),
        "sell_bank": winner["sell_bank"],
        "sell_price": float(winner["sell_price"]),
        "sell_advNo": winner.get("sell_advNo"),
        "sell_advertiserNo": winner.get("sell_advertiserNo"),
        "sell_binance_url": winner.get("sell_binance_url"),
        "sell_perfil_url": winner.get("sell_perfil_url"),
        "capital_vuelta": float(capital),
        "ganancia_vuelta": float(profit_vuelta.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "banco_compra_optimo": winner["buy_bank"],
        "precio_compra_sugerido": float(winner["buy_price"]),
        "banco_venta_optimo": winner["sell_bank"],
        "precio_venta_sugerido": float(winner["sell_price"]),
        "lote_abierto": bool(open_lot),
        "costo_base_usdt": float(base_price),
        "piso_minimo_venta": float(floor_price),
        "activo_optimo": winner["asset"],
        "mejor_par_spread_pct": float(winner["spread_net"]),
        "tienda_pasiva_compra": passive_stores["usdt"].get("buy_price"),
        "tienda_pasiva_venta_yape": passive_stores["usdt"].get("sell_price"),
        "ganancia_pasiva_vuelta": passive_stores["usdt"].get("net_profit_vuelta"),
        "passive_stores": passive_stores,
        "actualizado_en": datetime.now(timezone.utc).isoformat(),
    }


SMALL_ORDER_PAYMENT_TYPE_MAP = {
    "Yape": "Yape",
    "Interbank": "Interbank",
    "CreditBankofPeru": "CreditBankofPeru",
    "BancoDeCredito": "CreditBankofPeru",
}
SMALL_ORDER_PAYMENT_TYPES = set(SMALL_ORDER_PAYMENT_TYPE_MAP)
SMALL_ORDER_MAX_PRICE_DEVIATION = Decimal("0.015")
P2P_PRICE_HISTORY_THROTTLE_SECONDS = 60
LIMA_TIMEZONE = timezone(timedelta(hours=-5))


def filter_small_order_price_outliers(ads):
    if not ads:
        return []
    in_range_ads = [
        ad for ad in ads
        if PEN_STABLECOIN_PRICE_MIN
        <= Decimal(str(ad["price"]))
        <= PEN_STABLECOIN_PRICE_MAX
    ]
    if not in_range_ads:
        return []
    prices = sorted(Decimal(str(ad["price"])) for ad in in_range_ads)
    middle = len(prices) // 2
    median = (
        prices[middle]
        if len(prices) % 2
        else (prices[middle - 1] + prices[middle]) / Decimal("2")
    )
    if median <= 0:
        return in_range_ads
    return [
        ad for ad in in_range_ads
        if abs(Decimal(str(ad["price"])) - median)
        <= median * SMALL_ORDER_MAX_PRICE_DEVIATION
    ]


def save_p2p_price_history(scan):
    best_buy = scan.get("best_buy_price")
    best_sell = scan.get("best_sell_price")
    if best_buy is None or best_sell is None:
        return False

    best_buy_decimal = Decimal(str(best_buy))
    best_sell_decimal = Decimal(str(best_sell))
    if best_buy_decimal <= 0 or best_sell_decimal <= 0:
        return False

    amount_pen = float(scan["amount"])
    now = datetime.now(timezone.utc)
    with closing(db_connect()) as conn, conn:
        latest = conn.execute(
            """
            SELECT MAX(ts) AS latest_ts
            FROM p2p_price_history
            WHERE asset = ? AND amount_pen = ?
            """,
            ("USDT", amount_pen),
        ).fetchone()
        latest_ts = latest["latest_ts"] if latest else None
        if latest_ts:
            if isinstance(latest_ts, str):
                latest_ts = datetime.fromisoformat(latest_ts.replace("Z", "+00:00"))
            if latest_ts.tzinfo is None:
                latest_ts = latest_ts.replace(tzinfo=timezone.utc)
            if (now - latest_ts).total_seconds() < P2P_PRICE_HISTORY_THROTTLE_SECONDS:
                return False

        fee_rate = Decimal("0.0025")
        net_per_usdt = best_sell_decimal - best_buy_decimal - (
            best_buy_decimal + best_sell_decimal
        ) * fee_rate
        spread_net_pct = net_per_usdt / best_buy_decimal * Decimal("100")
        conn.execute(
            """
            INSERT INTO p2p_price_history
                (ts, asset, amount_pen, best_buy, best_sell, spread_net_pct)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                now.isoformat(),
                "USDT",
                amount_pen,
                float(best_buy_decimal),
                float(best_sell_decimal),
                float(spread_net_pct),
            ),
        )
    return True


@app.post("/api/binance/escaneo-pequeno")
async def scan_small_binance_orders(request: SmallOrderScanRequest):
    if any(payment not in SMALL_ORDER_PAYMENT_TYPES for payment in request.pay_types):
        raise HTTPException(status_code=422, detail="Método de pago no válido")
    normalized_pay_types = list(dict.fromkeys(
        SMALL_ORDER_PAYMENT_TYPE_MAP[payment] for payment in request.pay_types
    ))

    cache_key = (
        str(request.amount.normalize()),
        tuple(sorted(normalized_pay_types)),
        request.include_unverified,
    )
    lock = small_order_scan_locks.setdefault(cache_key, asyncio.Lock())
    async with lock:
        cached = small_order_scan_cache.get(cache_key)
        age = time.monotonic() - cached["saved_at"] if cached else None
        if cached and age < SMALL_ORDER_SCAN_CACHE_SECONDS:
            return {
                **cached["result"],
                "cached": True,
                "cache_age_seconds": round(age, 1),
            }

        publisher_type = None if request.include_unverified else "merchant"
        responses = await asyncio.gather(
            *(
                scan_binance_p2p(
                    asset="USDT",
                    fiat="PEN",
                    trade_type=trade_type,
                    pay_types=normalized_pay_types,
                    countries=[],
                    trans_amount=float(request.amount),
                    publisher_type=publisher_type,
                )
                for trade_type in ("SELL", "BUY")
            ),
            return_exceptions=True,
        )
        failed_responses = [response for response in responses if isinstance(response, Exception)]
        if failed_responses:
            if cached:
                logger.warning(
                    "Se usa el último escaneo pequeño guardado por error de Binance: %s",
                    failed_responses[0],
                )
                return {
                    **cached["result"],
                    "cached": True,
                    "stale": True,
                    "cache_age_seconds": round(age, 1),
                }
            failure = failed_responses[0]
            if isinstance(failure, HTTPException):
                raise failure
            logger.error(
                "Error inesperado en el escáner Binance P2P de montos pequeños",
                exc_info=(type(failure), failure, failure.__traceback__),
            )
            raise HTTPException(
                status_code=502,
                detail="No se pudo consultar el libro de Binance P2P",
            ) from failure

        eligible_books = {}
        for trade_type, ads in zip(("SELL", "BUY"), responses):
            eligible = [
                {
                    **ad,
                    "available_pen": ad["surplus_amount"] * ad["price"],
                    "is_mine": str(ad.get("advertiser_name") or "").casefold() == "moneygramp",
                }
                for ad in ads
                if Decimal(str(ad["min_amount"])) <= request.amount
                and Decimal(str(ad["max_amount"])) >= request.amount
            ]
            filtered = filter_small_order_price_outliers(eligible)
            # Apply outlier filtering first, then keep SELL descending and BUY ascending.
            eligible_books[trade_type] = sorted(
                filtered,
                key=lambda ad: Decimal(str(ad["price"])),
                reverse=trade_type == "SELL",
            )

        result = {
            "amount": float(request.amount),
            "pay_types": normalized_pay_types,
            "include_unverified": request.include_unverified,
            "books": eligible_books,
            "best_buy_price": (
                eligible_books["SELL"][0]["price"] if eligible_books["SELL"] else None
            ),
            "best_sell_price": (
                eligible_books["BUY"][0]["price"] if eligible_books["BUY"] else None
            ),
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "cached": False,
            "stale": False,
        }
        try:
            save_p2p_price_history(result)
        except DATABASE_ERRORS as exc:
            logger.exception("No se pudo guardar el historial de precios USDT/PEN")
            raise HTTPException(
                status_code=500,
                detail="No se pudo guardar el historial de precios USDT/PEN",
            ) from exc

        small_order_scan_cache[cache_key] = {
            "saved_at": time.monotonic(),
            "result": result,
        }
        return result


@app.get("/api/p2p/historial-precios")
async def get_p2p_price_history(
    horas: float = 24,
    hoy: bool = False,
    amount_pen: float = 50,
):
    if not 0 < horas <= 168:
        raise HTTPException(status_code=422, detail="El rango debe estar entre 0 y 168 horas.")
    if not 0 < amount_pen <= 50000:
        raise HTTPException(status_code=422, detail="El monto debe ser mayor que 0 y hasta S/ 50,000.")

    now = datetime.now(timezone.utc)
    if hoy:
        local_now = now.astimezone(LIMA_TIMEZONE)
        start_local = local_now.replace(hour=6, minute=0, second=0, microsecond=0)
        since = start_local.astimezone(timezone.utc)
    else:
        since = now - timedelta(hours=horas)

    try:
        with closing(db_connect()) as conn:
            rows = conn.execute(
                """
                SELECT ts, best_buy, best_sell, spread_net_pct
                FROM p2p_price_history
                WHERE asset = ? AND amount_pen = ? AND ts >= ?
                ORDER BY ts ASC
                """,
                ("USDT", amount_pen, since.isoformat()),
            ).fetchall()
    except DATABASE_ERRORS as exc:
        logger.exception("No se pudo consultar el historial de precios USDT/PEN")
        raise HTTPException(
            status_code=500,
            detail="No se pudo consultar el historial de precios USDT/PEN",
        ) from exc

    points = []
    for row in rows:
        timestamp = row["ts"]
        points.append({
            "ts": timestamp.isoformat() if isinstance(timestamp, datetime) else str(timestamp),
            "best_buy": float(row["best_buy"]),
            "best_sell": float(row["best_sell"]),
            "spread_net_pct": float(row["spread_net_pct"]),
        })

    if points:
        min_buy_point = min(points, key=lambda point: point["best_buy"])
        max_sell_point = max(points, key=lambda point: point["best_sell"])
        best_spread_point = max(points, key=lambda point: point["spread_net_pct"])
        avg_buy = sum(point["best_buy"] for point in points) / len(points)
        avg_sell = sum(point["best_sell"] for point in points) / len(points)
        current = points[-1]
        net_profit_per_300 = current["spread_net_pct"] * 3

        near_buy_minimum = current["best_buy"] <= min_buy_point["best_buy"] * 1.005
        below_average_buy = current["best_buy"] <= avg_buy
        near_sell_maximum = current["best_sell"] >= max_sell_point["best_sell"] * 0.995
        if net_profit_per_300 >= 1:
            advice_type = "VENDER"
            advice_title = "¡APROVECHA! Hora de poner tu tienda de VENTA"
        elif near_buy_minimum or below_average_buy:
            advice_type = "COMPRAR"
            advice_title = "¡APROVECHA! Hora de poner tu tienda de COMPRA"
        elif near_sell_maximum:
            advice_type = "VENDER"
            advice_title = "¡APROVECHA! Hora de poner tu tienda de VENTA"
        else:
            advice_type = "ESPERAR"
            advice_title = "Mercado estable — Mantén posición"

        advice_detail = (
            f"Compra S/ {current['best_buy']:.3f} "
            f"(mín. S/ {min_buy_point['best_buy']:.3f}, prom. S/ {avg_buy:.3f}); "
            f"venta S/ {current['best_sell']:.3f} "
            f"(máx. S/ {max_sell_point['best_sell']:.3f}, prom. S/ {avg_sell:.3f})."
        )
        summary = {
            "min_buy": {
                "ts": min_buy_point["ts"],
                "price": min_buy_point["best_buy"],
            },
            "max_sell": {
                "ts": max_sell_point["ts"],
                "price": max_sell_point["best_sell"],
            },
            "avg_buy": avg_buy,
            "avg_sell": avg_sell,
            "best_spread": {
                "ts": best_spread_point["ts"],
                "spread_net_pct": best_spread_point["spread_net_pct"],
            },
        }
        advice = {
            "tipo": advice_type,
            "titulo": advice_title,
            "detalle": advice_detail,
        }
    else:
        summary = {
            "min_buy": None,
            "max_sell": None,
            "avg_buy": None,
            "avg_sell": None,
            "best_spread": None,
        }
        advice = {
            "tipo": "ESPERAR",
            "titulo": "Esperando historial suficiente",
            "detalle": "Aún no hay registros USDT/PEN para este monto en el rango seleccionado.",
        }

    return {
        "asset": "USDT",
        "amount_pen": amount_pen,
        "horas": horas,
        "puntos": points,
        "resumen": summary,
        "aviso_horario": advice,
    }


def _evaluate_top10_p2p_pairs(sell_book, buy_book, capital):
    fee_rate = Decimal("0.0025")
    buy_candidates = [
        (position, Decimal(str(ad["price"])))
        for position, ad in enumerate(sell_book, start=1)
        if Decimal(str(ad["price"])) > 0
    ]
    sell_candidates = [
        (position, Decimal(str(ad["price"])))
        for position, ad in enumerate(buy_book, start=1)
        if Decimal(str(ad["price"])) > 0
    ]

    pairs = []
    for buy_position, buy_price in buy_candidates:
        for sell_position, sell_price in sell_candidates:
            net_per_usdt = sell_price - buy_price - (buy_price + sell_price) * fee_rate
            net_profit = capital / buy_price * net_per_usdt
            pairs.append({
                "posicion_compra": buy_position,
                "precio_compra": buy_price,
                "posicion_venta": sell_position,
                "precio_venta": sell_price,
                "ganancia_neta_vuelta": net_profit,
            })

    profitable_pairs = [pair for pair in pairs if pair["ganancia_neta_vuelta"] > 0]
    if profitable_pairs:
        selected = min(
            profitable_pairs,
            key=lambda pair: (
                pair["posicion_compra"] + pair["posicion_venta"],
                max(pair["posicion_compra"], pair["posicion_venta"]),
                -pair["ganancia_neta_vuelta"],
            ),
        )
        return {
            **selected,
            "rentable_en_top10": True,
            "punto_equilibrio": None,
            "combinaciones": pairs,
        }

    if buy_candidates:
        buy_position, buy_price = min(
            buy_candidates,
            key=lambda candidate: (candidate[1], candidate[0]),
        )
        break_even = buy_price * (Decimal("1") + fee_rate) / (Decimal("1") - fee_rate)
        price_tick = Decimal("0.001")
        minimum_profitable_sell = (
            (break_even / price_tick).to_integral_value(rounding=ROUND_CEILING) * price_tick
        )
        if minimum_profitable_sell <= break_even:
            minimum_profitable_sell += price_tick
        net_per_usdt = (
            minimum_profitable_sell - buy_price
            - (buy_price + minimum_profitable_sell) * fee_rate
        )
        return {
            "posicion_compra": buy_position,
            "precio_compra": buy_price,
            "posicion_venta": len(sell_candidates) + 1 if sell_candidates else 0,
            "precio_venta": minimum_profitable_sell,
            "ganancia_neta_vuelta": capital / buy_price * net_per_usdt,
            "rentable_en_top10": False,
            "punto_equilibrio": break_even,
            "combinaciones": pairs,
        }

    return {
        "posicion_compra": 0,
        "precio_compra": Decimal("0"),
        "posicion_venta": 0,
        "precio_venta": Decimal("0"),
        "ganancia_neta_vuelta": Decimal("0"),
        "rentable_en_top10": False,
        "punto_equilibrio": None,
        "combinaciones": pairs,
    }


@app.post("/api/ia/analizar-p2p", response_model=P2PAnalysisResponse)
async def analyze_p2p_with_gemini(request: P2PAnalysisRequest):
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="GEMINI_API_KEY no está configurada en el backend.",
        )

    scan = await scan_small_binance_orders(
        SmallOrderScanRequest(
            amount=request.amount,
            pay_types=request.pay_types,
            include_unverified=request.include_unverified,
        )
    )
    if scan.get("stale"):
        raise HTTPException(
            status_code=503,
            detail="Binance no respondió; no se analizarán precios desactualizados.",
        )
    sell_book = scan["books"]["SELL"][:10]
    buy_book = scan["books"]["BUY"][:10]
    top10_evaluation = _evaluate_top10_p2p_pairs(
        sell_book,
        buy_book,
        request.capital,
    )

    def compact_ads(ads):
        return [
            {
                "puesto": position,
                "anunciante": ad.get("advertiser_name"),
                "precio_pen": ad["price"],
                "disponible_pen": ad["available_pen"],
                "limites_pen": [ad["min_amount"], ad["max_amount"]],
                "metodos_pago": ad["payment_methods"],
                "tiempo_pago_min": ad.get("time_limit_min"),
            }
            for position, ad in enumerate(ads, start=1)
        ]

    analysis_context = {
        "amount": float(request.amount),
        "pay_types": request.pay_types,
        "include_unverified": request.include_unverified,
        "capital": float(request.capital),
        "commission_pct": 0.50,
        "comision_compra_pct": 0.25,
        "comision_venta_pct": 0.25,
        "active_buy_price": (
            float(request.active_buy_price)
            if request.active_buy_price is not None else None
        ),
        "active_sell_price": (
            float(request.active_sell_price)
            if request.active_sell_price is not None else None
        ),
        "sell_book_top10_desc": compact_ads(sell_book),
        "buy_book_top10_asc": compact_ads(buy_book),
        "combinaciones_top10": [
            {
                "posicion_compra": pair["posicion_compra"],
                "precio_compra": float(pair["precio_compra"]),
                "posicion_venta": pair["posicion_venta"],
                "precio_venta": float(pair["precio_venta"]),
                "ganancia_neta_vuelta": float(pair["ganancia_neta_vuelta"]),
            }
            for pair in top10_evaluation["combinaciones"]
        ],
        "mejor_combinacion_rentable": (
            {
                "posicion_compra": top10_evaluation["posicion_compra"],
                "precio_compra": float(top10_evaluation["precio_compra"]),
                "posicion_venta": top10_evaluation["posicion_venta"],
                "precio_venta": float(top10_evaluation["precio_venta"]),
                "ganancia_neta_vuelta": float(top10_evaluation["ganancia_neta_vuelta"]),
            }
            if top10_evaluation["rentable_en_top10"] else None
        ),
        "precio_minimo_venta_rentable": (
            float(top10_evaluation["precio_venta"])
            if not top10_evaluation["rentable_en_top10"]
            and top10_evaluation["precio_venta"] > 0
            else None
        ),
    }
    system_instruction = (
        "Analiza solo los puestos #1-#10 de la primera página para el monto filtrado "
        "(prioridad S/30-S/50). SELL descendente es COMPRA; BUY ascendente es VENTA. "
        "Prioriza rotación rápida cerca del #1, pero evita guerras de precio: en COMPRA "
        "elige el precio más alto que conserve margen; si no, baja dentro del Top 10. "
        "En VENTA nunca cruces por debajo del punto de equilibrio. La comisión total es "
        "siempre 0.50% (0.25% por lado). Si alguna combinación Top 10 tiene neto > S/0.00 "
        "para el capital indicado, debes elegir una combinación rentable y usar MANTENER "
        "o SUBIR_COMPRA; está prohibido responder ESPERAR. Usa ESPERAR solo si ninguna "
        "combinación Top 10 da neto positivo e indica el precio mínimo de venta rentable. "
        "Usa los cálculos y puestos entregados, no inventes datos. Español, JSON estricto "
        "del esquema y razón de máximo dos líneas."
    )

    client = genai.Client(api_key=api_key)
    try:
        async with client.aio as async_client:
            interaction = await asyncio.wait_for(
                async_client.interactions.create(
                    model=os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite"),
                    system_instruction=system_instruction,
                    input=json.dumps(analysis_context, ensure_ascii=False),
                    response_format={
                        "type": "text",
                        "mime_type": "application/json",
                        "schema": P2PAnalysisResponse.model_json_schema(),
                    },
                    generation_config={
                        "thinking_level": "low",
                        "max_output_tokens": 400,
                    },
                    store=False,
                ),
                timeout=15.0,
            )
    except asyncio.TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail="Gemini no respondió dentro de 15 segundos; vuelve a intentarlo.",
        ) from exc
    except APIError as exc:
        logger.warning("Gemini rechazó el análisis P2P: %s", exc)
        raise HTTPException(
            status_code=502,
            detail="Gemini no pudo completar el análisis P2P.",
        ) from exc
    finally:
        client.close()

    try:
        recommendation = P2PAnalysisResponse.model_validate_json(interaction.output_text)
    except (ValidationError, TypeError, json.JSONDecodeError) as exc:
        logger.warning("Gemini devolvió JSON inválido para el análisis P2P: %s", exc)
        raise HTTPException(
            status_code=502,
            detail="Gemini devolvió una recomendación con formato inválido.",
        ) from exc

    if top10_evaluation["rentable_en_top10"]:
        if recommendation.accion not in ("MANTENER", "SUBIR_COMPRA"):
            recommendation.accion = "SUBIR_COMPRA"
        recommendation.precio_compra_sugerido = float(top10_evaluation["precio_compra"])
        recommendation.precio_venta_sugerido = float(top10_evaluation["precio_venta"])
        recommendation.posicion_estimada_compra = top10_evaluation["posicion_compra"]
        recommendation.posicion_estimada_venta = top10_evaluation["posicion_venta"]
        recommendation.ganancia_neta_vuelta = float(
            top10_evaluation["ganancia_neta_vuelta"]
        )
        recommendation.razon = (
            f"Top 10 #{top10_evaluation['posicion_compra']}/"
            f"#{top10_evaluation['posicion_venta']}: neto "
            f"+S/ {top10_evaluation['ganancia_neta_vuelta']:.2f} tras comisión Maker 0.50%; "
            "se prioriza rotación rápida con margen positivo."
        )
    else:
        recommendation.accion = "ESPERAR"
        recommendation.precio_compra_sugerido = float(top10_evaluation["precio_compra"])
        recommendation.precio_venta_sugerido = float(top10_evaluation["precio_venta"])
        recommendation.posicion_estimada_compra = top10_evaluation["posicion_compra"]
        recommendation.posicion_estimada_venta = top10_evaluation["posicion_venta"]
        recommendation.ganancia_neta_vuelta = float(
            top10_evaluation["ganancia_neta_vuelta"]
        )
        if top10_evaluation["punto_equilibrio"] is not None:
            recommendation.razon = (
                "No hay combinación rentable en el Top 10. Para compra a "
                f"S/ {top10_evaluation['precio_compra']:.3f}, vende desde "
                f"S/ {top10_evaluation['precio_venta']:.3f} para superar el "
                "punto de equilibrio con comisión Maker 0.50%."
            )
        else:
            recommendation.razon = (
                "No hay precios de compra válidos en el Top 10 para calcular una "
                "combinación rentable ni su punto de equilibrio."
            )
    return recommendation


@app.post("/binance/sincronizar")
async def sincronizar_binance():
    api_key = os.getenv("BINANCE_API_KEY")
    secret_key = os.getenv("BINANCE_SECRET_KEY")
    if not api_key or not secret_key:
        raise HTTPException(
            status_code=503,
            detail="Configura BINANCE_API_KEY y BINANCE_SECRET_KEY en backend/.env",
        )

    params = {
        "timestamp": int(time.time() * 1000),
        "recvWindow": 5000,
        "page": 1,
        "rows": 100,
    }
    query = urlencode(params)
    signature = hmac.new(
        secret_key.encode("utf-8"),
        query.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

    async with httpx.AsyncClient(timeout=30.0) as client:
        try:
            response = await client.get(
                f"{BINANCE_C2C_HISTORY_URL}?{query}&signature={signature}",
                headers={"X-MBX-APIKEY": api_key},
            )
        except httpx.RequestError as exc:
            raise HTTPException(
                status_code=502,
                detail="No se pudo conectar con Binance",
            ) from exc

    try:
        result = response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=502,
            detail="Binance devolvió una respuesta no válida",
        ) from exc

    if response.is_error or (
        isinstance(result, dict)
        and result.get("code") not in (None, "000000", 0, "0")
    ):
        raise HTTPException(status_code=502, detail=response.text)

    orders = order_history_rows(result)
    if not all(isinstance(order, dict) and order.get("orderNumber") for order in orders):
        raise HTTPException(status_code=502, detail="Binance devolvió una orden sin orderNumber")

    try:
        with closing(db_connect()) as conn, conn:
            for order in orders:
                order_id = str(order["orderNumber"])
                total_fiat = order_total_fiat(order)
                order_type = str(order.get("tradeType", "")).upper()
                order_status = str(order.get("orderStatus", "SINCRONIZADO"))
                order_itf = itf_decimal(total_fiat)

                previous_movement = conn.execute(
                    "SELECT banco, cambio_saldo, itf FROM movimientos_bancarios WHERE order_id = ?",
                    (order_id,),
                ).fetchone()
                if previous_movement:
                    conn.execute(
                        """
                        UPDATE saldos_bancos
                        SET saldo_disponible = saldo_disponible - ?,
                            itf_acumulado = itf_acumulado - ?
                        WHERE banco = ?
                        """,
                        (previous_movement[1], previous_movement[2], previous_movement[0]),
                    )
                    conn.execute("DELETE FROM movimientos_bancarios WHERE order_id = ?", (order_id,))

                conn.execute(
                    """
                    INSERT INTO operaciones
                        (id, fecha, tipo, monto_fiat, monto_crypto, precio, itf, metodo_pago, estado)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        fecha = excluded.fecha,
                        tipo = excluded.tipo,
                        monto_fiat = excluded.monto_fiat,
                        monto_crypto = excluded.monto_crypto,
                        precio = excluded.precio,
                        itf = excluded.itf,
                        metodo_pago = excluded.metodo_pago,
                        estado = excluded.estado
                    """,
                    (
                        order_id,
                        datetime.fromtimestamp(
                            int(order.get("createTime", time.time() * 1000)) / 1000,
                            tz=timezone.utc,
                        ).isoformat(),
                        order_type,
                        float(total_fiat),
                        float(to_decimal(order.get("amount"))),
                        float(to_decimal(order.get("unitPrice"))),
                        float(order_itf),
                        order_payment_methods(order),
                        order_status,
                    ),
                )

                bank = bank_for_order(order)
                if not bank or not order_is_completed(order):
                    continue
                if order_type == "BUY":
                    balance_change = -total_fiat - order_itf
                elif order_type == "SELL":
                    balance_change = total_fiat - order_itf
                else:
                    continue

                conn.execute(
                    """
                    UPDATE saldos_bancos
                    SET saldo_disponible = saldo_disponible + ?,
                        itf_acumulado = itf_acumulado + ?
                    WHERE banco = ?
                    """,
                    (float(balance_change), float(order_itf), bank),
                )
                conn.execute(
                    """
                    INSERT INTO movimientos_bancarios (order_id, banco, cambio_saldo, itf)
                    VALUES (?, ?, ?, ?)
                    """,
                    (order_id, bank, float(balance_change), float(order_itf)),
                )
    except (sqlite3.Error, psycopg2.Error, ValueError, TypeError, OverflowError) as exc:
        raise HTTPException(status_code=500, detail="No se pudo guardar el historial de Binance") from exc

    return {"sincronizados": len(orders), "historial": result}


@app.get("/bancos/liquidez")
async def get_liquidez_bancos():
    try:
        with closing(db_connect()) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                """
                SELECT banco, saldo_inicial, saldo_disponible, itf_acumulado
                FROM saldos_bancos
                ORDER BY CASE banco
                    WHEN 'BCP' THEN 1
                    WHEN 'Interbank' THEN 2
                    WHEN 'BBVA' THEN 3
                    WHEN 'Yape' THEN 4
                END
                """
            ).fetchall()
    except DATABASE_ERRORS as exc:
        raise HTTPException(status_code=500, detail="No se pudo consultar la liquidez bancaria") from exc

    return [
        {
            "banco": row["banco"],
            "nombre": BANCO_CANALES[row["banco"]][0],
            "saldo_inicial": row["saldo_inicial"],
            "saldo_disponible": row["saldo_disponible"],
            "itf_acumulado": row["itf_acumulado"],
        }
        for row in rows
    ]


@app.post("/bancos/saldo-inicial")
async def guardar_saldo_inicial(request: SaldoInicialRequest):
    if request.banco not in BANCO_CANALES:
        raise HTTPException(status_code=422, detail="Banco no válido")
    if not request.saldo_inicial.is_finite() or request.saldo_inicial < 0:
        raise HTTPException(status_code=422, detail="El saldo inicial debe ser un monto válido no negativo")

    try:
        with closing(db_connect()) as conn, conn:
            row = conn.execute(
                "SELECT saldo_inicial, saldo_disponible FROM saldos_bancos WHERE banco = ?",
                (request.banco,),
            ).fetchone()
            if row is None:
                raise HTTPException(status_code=404, detail="No se encontró el canal bancario")
            adjustment = request.saldo_inicial - to_decimal(row[0])
            new_available = to_decimal(row[1]) + adjustment
            conn.execute(
                """
                UPDATE saldos_bancos
                SET saldo_inicial = ?, saldo_disponible = ?
                WHERE banco = ?
                """,
                (float(request.saldo_inicial), float(new_available), request.banco),
            )
            updated = conn.execute(
                """
                SELECT banco, saldo_inicial, saldo_disponible, itf_acumulado
                FROM saldos_bancos WHERE banco = ?
                """,
                (request.banco,),
            ).fetchone()
    except DATABASE_ERRORS as exc:
        raise HTTPException(status_code=500, detail="No se pudo actualizar el saldo inicial") from exc

    return {
        "banco": updated[0],
        "nombre": BANCO_CANALES[updated[0]][0],
        "saldo_inicial": updated[1],
        "saldo_disponible": updated[2],
        "itf_acumulado": updated[3],
    }


@app.get("/resumen-real")
async def get_resumen_real():
    try:
        with closing(db_connect()) as conn, conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                """
                SELECT id, fecha, tipo, monto_fiat, monto_crypto, precio, metodo_pago, estado
                FROM operaciones
                ORDER BY fecha DESC, id DESC
                """
            ).fetchall()
    except DATABASE_ERRORS as exc:
        raise HTTPException(status_code=500, detail="No se pudo consultar el registro de operaciones") from exc

    completed = [
        row for row in rows
        if str(row["estado"]).upper() in {"4", "COMPLETED", "SUCCESS", "FINISHED"}
    ]
    volume = sum((to_decimal(row["monto_fiat"]) for row in completed), Decimal("0"))
    itf_total = sum((itf_decimal(to_decimal(row["monto_fiat"])) for row in completed), Decimal("0"))
    buys = sum(
        (to_decimal(row["monto_fiat"]) for row in completed if str(row["tipo"]).upper() == "BUY"),
        Decimal("0"),
    )
    sells = sum(
        (to_decimal(row["monto_fiat"]) for row in completed if str(row["tipo"]).upper() == "SELL"),
        Decimal("0"),
    )
    usdt_buys = sum(
        (to_decimal(row["monto_crypto"]) for row in completed if str(row["tipo"]).upper() == "BUY"),
        Decimal("0"),
    )
    usdt_sells = sum(
        (to_decimal(row["monto_crypto"]) for row in completed if str(row["tipo"]).upper() == "SELL"),
        Decimal("0"),
    )
    inventory_lots = []
    for row in reversed(completed):
        quantity = to_decimal(row["monto_crypto"])
        if str(row["tipo"]).upper() == "BUY":
            inventory_lots.append({
                "remaining": quantity,
                "price": to_decimal(row["precio"]),
            })
        elif str(row["tipo"]).upper() == "SELL":
            quantity_to_close = quantity
            for lot in inventory_lots:
                used = min(lot["remaining"], quantity_to_close)
                lot["remaining"] -= used
                quantity_to_close -= used
                if quantity_to_close <= 0:
                    break

    inventory_usdt = usdt_buys - usdt_sells
    weighted_inventory_cost = sum(
        (lot["remaining"] * lot["price"] for lot in inventory_lots),
        Decimal("0"),
    )
    average_inventory_cost = (
        weighted_inventory_cost / inventory_usdt
        if inventory_usdt > 0 else Decimal("0")
    )

    return {
        "volumen_total_pen": float(volume.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "ganancia_neta_imponible": float((sells - buys - itf_total).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "itf_acumulado": float(itf_total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "usdt_comprados": float(usdt_buys.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)),
        "usdt_vendidos": float(usdt_sells.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)),
        "inventario_usdt_actual": float(inventory_usdt.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)),
        "costo_promedio_inventario": float(average_inventory_cost.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)),
        "ultimas_ordenes": [
            {
                "id": row["id"],
                "fecha": row["fecha"],
                "tipo": row["tipo"],
                "monto_fiat": row["monto_fiat"],
                "monto_crypto": row["monto_crypto"],
                "precio": row["precio"],
                "metodo_pago": row["metodo_pago"],
                "estado": row["estado"],
            }
            for row in rows[:20]
        ],
    }


@app.get("/mercado/vigilante")
async def get_vigilante(
    precio_compra: Decimal,
    capital: Decimal,
    banco: str = "BancoDeCredito",
    precio_anterior: Optional[Decimal] = None,
):
    if (
        not precio_compra.is_finite()
        or not capital.is_finite()
        or precio_compra <= 0
        or capital <= 0
    ):
        raise HTTPException(status_code=422, detail="precio_compra y capital deben ser mayores que cero")
    if banco not in BINANCE_PAY_TYPES:
        raise HTTPException(status_code=422, detail="Banco no válido")

    pay_type = banco
    try:
        ads = await scan_binance_p2p(trade_type="SELL", pay_types=[pay_type])
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail="No se pudo consultar el mercado P2P de Binance") from exc

    aliases = {value.casefold().replace(" ", "") for value in BINANCE_PAY_TYPES[banco]}
    matching_ads = [
        ad for ad in ads
        if any(method.casefold().replace(" ", "") in aliases for method in ad["payment_methods"])
    ]
    matching_ads.sort(key=lambda ad: Decimal(str(ad["price"])))
    if not matching_ads:
        raise HTTPException(status_code=502, detail=f"No hay ofertas de venta disponibles para {banco}")

    market_price = Decimal(str(matching_ads[min(1, len(matching_ads) - 1)]["price"]))
    buy_itf = itf_decimal(capital)
    maker_fee = capital * Decimal("0.0016")
    crypto_amount = capital / precio_compra
    cost_with_buy_costs = capital + maker_fee + buy_itf
    floor_without_sell_itf = cost_with_buy_costs / crypto_amount
    price_step = Decimal("0.001")
    market_suggestion = market_price - price_step
    expected_sale = max(market_suggestion, floor_without_sell_itf) * crypto_amount
    sell_itf_rate = Decimal("0.00005") if expected_sale >= Decimal("1000") else Decimal("0")
    piso_minimo = cost_with_buy_costs / (crypto_amount * (Decimal("1") - sell_itf_rate))

    if market_suggestion < piso_minimo:
        market_suggestion = piso_minimo.quantize(price_step, rounding=ROUND_CEILING)

    sale_total = crypto_amount * market_suggestion
    sell_itf = itf_decimal(sale_total)
    gain = sale_total - capital - maker_fee - buy_itf - sell_itf
    if market_price < piso_minimo:
        alert = "roja"
    elif precio_anterior is not None and market_price > precio_anterior:
        alert = "amarilla"
    else:
        alert = "verde"

    return {
        "piso_minimo_venta": float(piso_minimo),
        "precio_optimo_venta": float(market_suggestion),
        "ganancia_estimada_pen": float(gain.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "estado_alerta": alert,
        "precio_referencia_mercado": float(market_price),
        "capital": float(capital),
        "banco": banco,
        "ofertas_consideradas": len(matching_ads),
    }

@app.get("/reporte/resumen")
async def get_resumen():
    conn = db_connect()
    cursor = conn.cursor()
    cursor.execute("SELECT SUM(monto_fiat) as volumen, SUM(itf) as itf_total, COUNT(*) as total_ops FROM operaciones")
    res = cursor.fetchone()
    
    volumen = res['volumen'] or 0
    itf = res['itf_total'] or 0
    # Ganancia estimada (simulada al 1.5% para el reporte)
    ganancia_bruta = volumen * 0.015
    ganancia_neta = ganancia_bruta - itf
    
    conn.close()
    return {
        "volumen_total": round(volumen, 2),
        "itf_total": round(itf, 2),
        "ganancia_neta_imponible": round(ganancia_neta, 2),
        "total_operaciones": res['total_ops']
    }

@app.get("/reporte/exportar-csv")
async def exportar_csv():
    conn = db_connect()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM operaciones")
    rows = cursor.fetchall()
    conn.close()

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["ID", "Fecha", "Tipo", "Monto Fiat", "Monto Crypto", "Precio", "ITF", "Metodos Pago", "Estado"])
    writer.writerows(rows)
    output.seek(0)
    return StreamingResponse(
        output,
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=reporte_p2p_peru.csv"}
    )

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
