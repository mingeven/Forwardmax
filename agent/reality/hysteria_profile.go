package reality

import (
	"net"
	"strconv"
)

// Hysteria's sole outbound is the authenticated loopback relay. The relay
// validates the original numeric SOCKS target and is the only TCP dialer.
// An ACL on Hysteria itself would resolve target hostnames before filtering.
func hysteriaServerProfile(port int, address, bundle, password string, link *relay) object {
	return object{
		"listen":     net.JoinHostPort(address, strconv.Itoa(port)),
		"tls":        object{"cert": bundle, "key": bundle, "sniGuard": "strict"},
		"auth":       object{"type": "password", "password": password},
		"disableUDP": true,
		"outbounds": []object{{"name": "fixed", "type": "socks5", "socks5": object{
			"addr": link.listener.Addr().String(), "username": "forwardmax", "password": link.secret,
		}}},
	}
}

func hysteriaClientProfile(port int, address, domain, password string, socksPort int, socksPassword, ca string) object {
	tls := object{"sni": domain}
	if ca != "" {
		tls["ca"] = ca
	}
	return object{
		"server": net.JoinHostPort(address, strconv.Itoa(port)),
		"auth":   password,
		"tls":    tls,
		"socks5": object{"listen": net.JoinHostPort("127.0.0.1", strconv.Itoa(socksPort)),
			"username": "forwardmax", "password": socksPassword, "disableUDP": true},
	}
}

func deployedHysteriaProfile(s Spec, address string, port int, certificate hysteriaTLS, link *relay) object {
	config := hysteriaServerProfile(port, address, certificate.bundle, s.Password, link)
	if s.PrivateCA {
		// IP clients may omit SNI. The client still verifies the certificate
		// against its resource CA and the IP or DNS SAN.
		config["tls"].(object)["sniGuard"] = "disable"
	}
	if s.Congestion != "" {
		config["congestion"] = object{"type": "bbr"}
		config["ignoreClientBandwidth"] = s.Congestion == "bbr"
	}
	if s.Congestion == "brutal" {
		config["bandwidth"] = object{"up": strconv.Itoa(s.SendMbps) + " mbps", "down": strconv.Itoa(s.ReceiveMbps) + " mbps"}
	}
	return config
}
