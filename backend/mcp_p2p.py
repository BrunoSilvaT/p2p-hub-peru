import asyncio
from mcp.server.fastmcp import FastMCP
import httpx

# Inicializar MCP Server
mcp = FastMCP("Binance P2P Peru")

BINANCE_P2P_URL = "https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search"

@mcp.tool()
async def buscar_mejores_precios(asset: str = "USDT", trade_type: str = "BUY") -> str:
    """Busca los 5 mejores precios en Binance P2P para Perú."""
    payload = {
        "asset": asset,
        "fiat": "PEN",
        "merchantCheck": False,
        "page": 1,
        "payTypes": [],
        "publisherType": None,
        "rows": 5,
        "tradeType": trade_type
    }
    
    async with httpx.AsyncClient() as client:
        response = await client.post(BINANCE_P2P_URL, json=payload)
        if response.status_code != 200:
            return "Error al conectar con Binance"
        
        data = response.json()
        results = []
        for item in data.get("data", []):
            adv = item.get("adv", {})
            user = item.get("advertiser", {})
            results.append(f"Vendedor: {user.get('nickName')} | Precio: S/ {adv.get('price')} | Min: S/ {adv.get('minSingleTransAmount')}")
            
        return "\n".join(results)

if __name__ == "__main__":
    mcp.run()
