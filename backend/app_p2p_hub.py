from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
import sqlite3
import psycopg2
from psycopg2.extras import DictCursor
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
from pydantic import BaseModel
from typing import List, Optional, Dict
from datetime import datetime, timezone
from dotenv import load_dotenv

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


# Lógica del Escáner de Binance
BINANCE_P2P_URL = "https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search"
BINANCE_C2C_HISTORY_URL = "https://api.binance.com/sapi/v1/c2c/orderMatch/listUserOrderHistory"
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


async def scan_binance_p2p(asset: str = "USDT", fiat: str = "PEN", trade_type: str = "BUY", pay_types: List[str] = []):
    payload = {
        "asset": asset,
        "fiat": fiat,
        "merchantCheck": False,
        "page": 1,
        "payTypes": pay_types,
        "publisherType": None,
        "rows": 20,
        "tradeType": trade_type
    }
    
    async with httpx.AsyncClient() as client:
        response = await client.post(BINANCE_P2P_URL, json=payload)
        if response.status_code != 200:
            raise HTTPException(status_code=500, detail="Error al conectar con Binance P2P")
        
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
                "advertiser_name": advertiser.get("nickName"),
                "price": price,
                "min_amount": min_amount,
                "max_amount": float(adv.get("maxSingleTransAmount")),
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
            if signal["ganancia_2500"] > 0:
                await send_cooled_telegram_alert(
                    "oportunidad_rentable",
                    (
                        "Oportunidad rentable en Binance P2P Perú\n"
                        f"Señal: {signal['senal']} · Spread neto: {signal['spread_neto_pct']:.3f}%\n"
                        f"Compra {signal['compra_banco']} a S/ {signal['compra_precio']:.3f} · "
                        f"Venta {signal['venta_banco']} a S/ {signal['venta_precio']:.3f}\n"
                        f"Ganancia estimada por S/ 2,500: S/ {signal['ganancia_2500']:.2f}"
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
async def radar_senal_automatica(min_yape: float = 100.0, min_bancos: float = 1000.0):
    binance_banks = {
        "BCP": "BancoDeCredito",
        "Interbank": "Interbank",
        "BBVA": "BBVAPeru",
        "Yape": "Yape",
    }
    costs_rate = Decimal("0.0033")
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
        for (bank, side, _), ads in zip(scan_keys, results):
            eligible.setdefault(bank, {})[side] = []
            if isinstance(ads, Exception):
                continue
            minimum_amount = min_yape_amount if bank == "Yape" else min_bank_amount
            filtered_ads = [
                ad for ad in ads
                if Decimal(str(ad["min_amount"])) >= minimum_amount
            ]
            eligible[bank][side] = bank_ads(filtered_ads, bank)
        return eligible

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
                top2 = public_buy_ads[min(1, len(public_buy_ads) - 1)]
                maker_buy = (
                    Decimal(str(top2["price"])) + mill
                ).quantize(mill, rounding=ROUND_HALF_UP)
                if maker_buy > 0:
                    buy_opportunities.append({"banco": bank, "precio": maker_buy})
            if public_sell_ads:
                top2 = public_sell_ads[min(1, len(public_sell_ads) - 1)]
                maker_sell = (
                    Decimal(str(top2["price"])) - mill
                ).quantize(mill, rounding=ROUND_HALF_UP)
                if maker_sell > 0:
                    sell_opportunities.append({"banco": bank, "precio": maker_sell})
        if not buy_opportunities or not sell_opportunities:
            return None
        maker_buy = max(buy_opportunities, key=lambda opportunity: opportunity["precio"])
        maker_sell = min(sell_opportunities, key=lambda opportunity: opportunity["precio"])
        spread_net_pct = (
            (maker_sell["precio"] - maker_buy["precio"])
            / maker_buy["precio"]
            * Decimal("100")
        ) - Decimal("0.33")
        return maker_buy, maker_sell, spread_net_pct

    try:
        usdt_eligible = await scan_asset("USDT")
    except Exception as exc:
        raise HTTPException(status_code=502, detail="No se pudo consultar el mercado USDT/PEN de Binance") from exc

    usdt_prices = get_maker_prices(usdt_eligible)
    if usdt_prices is None:
        raise HTTPException(
            status_code=502,
            detail="No hay anuncios elegibles de compra o venta USDT para el radar",
        )

    best_buy, best_sell, spread_net = usdt_prices
    yape_sell_ads = sorted(
        usdt_eligible.get("Yape", {}).get("BUY", []),
        key=lambda ad: Decimal(str(ad["price"])),
    )
    if not yape_sell_ads:
        yape_sell_ads = sorted(
            (
                ad
                for bank in ("BCP", "Interbank")
                for ad in usdt_eligible.get(bank, {}).get("BUY", [])
            ),
            key=lambda ad: Decimal(str(ad["price"])),
        )
    if not yape_sell_ads:
        yape_sell_ads = sorted(
            (
                ad
                for sides in usdt_eligible.values()
                for ad in sides.get("BUY", [])
            ),
            key=lambda ad: Decimal(str(ad["price"])),
        )
    yape_top2_sell = yape_sell_ads[min(1, len(yape_sell_ads) - 1)]
    passive_sell = (
        Decimal(str(yape_top2_sell["price"])) - mill
    ).quantize(mill, rounding=ROUND_HALF_UP)

    public_buy_book = sorted(
        (
            ad
            for sides in usdt_eligible.values()
            for ad in sides.get("SELL", [])
        ),
        key=lambda ad: Decimal(str(ad["price"])),
        reverse=True,
    )
    if len(public_buy_book) >= 6:
        passive_buy = Decimal(str(public_buy_book[5]["price"])).quantize(
            mill,
            rounding=ROUND_HALF_UP,
        )
    else:
        buy_top2 = Decimal(str(public_buy_book[min(1, len(public_buy_book) - 1)]["price"]))
        passive_buy = (buy_top2 - Decimal("0.015")).quantize(
            mill,
            rounding=ROUND_HALF_UP,
        )
    if passive_buy <= 0 or passive_sell <= passive_buy:
        raise HTTPException(status_code=502, detail="No se pudo calcular una vuelta pasiva USDT rentable")
    passive_profit = Decimal("2500") * (
        (passive_sell - passive_buy) / passive_buy - costs_rate
    )

    optimal_asset = "USDT"
    best_pair_spread = spread_net
    try:
        usdc_eligible = await scan_asset("USDC")
        usdc_prices = get_maker_prices(usdc_eligible)
        if usdc_prices is not None and usdc_prices[2] > best_pair_spread:
            optimal_asset = "USDC"
            best_pair_spread = usdc_prices[2]
    except Exception:
        pass

    open_lot = get_last_open_buy()
    base_price = best_buy["precio"]
    floor_price = base_price * (Decimal("1") + costs_rate)

    def net_profit(capital: Decimal) -> Decimal:
        return capital * (
            (best_sell["precio"] - best_buy["precio"]) / best_buy["precio"]
            - costs_rate
        )

    action = "OPERAR MAKER" if spread_net >= Decimal("0.45") else "ESPERAR (SPREAD BAJO)"

    return {
        "senal": action,
        "accion": action,
        "spread_neto_pct": float(spread_net),
        "compra_banco": best_buy["banco"],
        "compra_precio": float(best_buy["precio"]),
        "venta_banco": best_sell["banco"],
        "venta_precio": float(best_sell["precio"]),
        "ganancia_2500": float(net_profit(Decimal("2500")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "ganancia_5000": float(net_profit(Decimal("5000")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "banco_compra_optimo": best_buy["banco"],
        "precio_compra_sugerido": float(best_buy["precio"]),
        "banco_venta_optimo": best_sell["banco"],
        "precio_venta_sugerido": float(best_sell["precio"]),
        "ganancia_neta_por_2500": float(net_profit(Decimal("2500")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "ganancia_neta_por_5000": float(net_profit(Decimal("5000")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "lote_abierto": bool(open_lot),
        "costo_base_usdt": float(base_price),
        "piso_minimo_venta": float(floor_price),
        "activo_optimo": optimal_asset,
        "mejor_par_spread_pct": float(best_pair_spread),
        "tienda_pasiva_compra": float(passive_buy),
        "tienda_pasiva_venta_yape": float(passive_sell),
        "ganancia_pasiva_2500": float(passive_profit.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "actualizado_en": datetime.now(timezone.utc).isoformat(),
    }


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
