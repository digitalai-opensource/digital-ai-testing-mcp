import io.appium.java_client.ios.IOSDriver;
import io.appium.java_client.ios.options.XCUITestOptions;
import org.testng.annotations.*;
import io.appium.java_client.AppiumBy;
import org.openqa.selenium.By;
import org.openqa.selenium.WebElement;
import org.openqa.selenium.support.ui.ExpectedConditions;
import org.openqa.selenium.support.ui.WebDriverWait;

import java.net.MalformedURLException;
import java.net.URI;
import java.time.Duration;

public class LocaliOSTest {

    private IOSDriver driver;

    @BeforeMethod
    public void setUp() throws MalformedURLException {
        XCUITestOptions options = new XCUITestOptions();
        options.setCapability("digitalai:testName", "[Enter Test Name here]");
        options.setCapability("digitalai:accessKey", "[Enter Your Access key here]");
        options.setCapability("digitalai:deviceQuery", "@os='ios' and @category='[Enter PHONE/TABLET here]'");
        options.setApp("[APP_CLOUD_REF]");
        options.setBundleId("[BUNDLE_ID]");
        driver = new IOSDriver(URI.create("[Enter Instance here]/wd/hub").toURL(), options);
    }

    // Explicit wait: polls until the element is visible (20 s), then returns it. Used instead of an implicit wait —
    // never mix the two (every miss then waits implicit + explicit, and the real timeout becomes unpredictable).
    private WebElement find(By by) {
        return new WebDriverWait(driver, Duration.ofSeconds(20)).until(ExpectedConditions.visibilityOfElementLocated(by));
    }

    @Test
    public void [TEST_METHOD]() {
        // [BEGIN_DEMO_STEPS]
        // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
        // Expected outcome: the payment is confirmed and the app is back on its home screen.
        find(AppiumBy.accessibilityId("usernameTextField")).sendKeys("company");  // Enter the user name -> expect: the field holds it
        find(AppiumBy.accessibilityId("passwordTextField")).sendKeys("company");  // Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
        find(AppiumBy.accessibilityId("loginButton")).click();  // Log in -> expect: the home screen with Make Payment
        find(AppiumBy.accessibilityId("makePaymentButton")).click();  // Open Make Payment -> expect: the payment form
        find(AppiumBy.accessibilityId("phoneTextField")).sendKeys("0501234567");  // Enter the phone number -> expect: the field holds it
        find(AppiumBy.accessibilityId("nameTextField")).sendKeys("John Snow");  // Enter the payee name -> expect: the field holds it
        find(AppiumBy.accessibilityId("amountTextField")).sendKeys("50");  // Enter the amount -> expect: the field holds it
        find(AppiumBy.accessibilityId("countryButton")).click();  // Open the country list -> expect: the list of countries
        find(AppiumBy.accessibilityId("Switzerland")).click();  // Pick Switzerland -> expect: the form shows Switzerland
        find(AppiumBy.accessibilityId("sendPaymentButton")).click();  // Send the payment -> expect: a confirmation dialog
        find(AppiumBy.accessibilityId("Yes")).click();  // Confirm the payment -> expect: back on the home screen
        // [END_DEMO_STEPS]
    }

    @AfterMethod
    public void tearDown() {
        if (driver == null) return;
        try {
            System.out.println("Report URL: " + driver.getCapabilities().getCapability("digitalai:reportUrl"));
            System.out.println("Report Test ID: " + driver.getCapabilities().getCapability("digitalai:reportTestId"));
        } catch (Exception ignored) {}
        try {
            driver.quit();
        } catch (Exception ignored) {}
    }
}
